// api/webhook-product-create.js
const sharp = require('sharp');
const { waitUntil } = require('@vercel/functions');

const FRAME_SIZE = { width: 2048, height: 2048 };
const MAX_IMAGE_SIZE = 1800;
const SHOPIFY_API_VERSION = '2023-10';
const RATE_LIMIT_DELAY_MS = 600; // ~2 req/s max côté REST Shopify

// Étend la durée max de la fonction (par défaut 10s sur le plan Hobby)
// pour laisser le temps au traitement en arrière-plan (waitUntil) de
// se terminer, même sur un produit avec plusieurs images.
export const config = {
  maxDuration: 60
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const productData = req.body;
  const productTitle = productData?.title || 'Sans titre';
  const productId = productData?.id;

  console.log(`🆕 Webhook reçu pour: "${productTitle}" (ID: ${productId})`);

  if (!productId) {
    return res.status(400).json({ status: 'error', message: 'productId manquant dans le payload' });
  }

  const SHOPIFY_SHOP_URL = process.env.SHOPIFY_SHOP_URL;
  const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

  if (!SHOPIFY_SHOP_URL || !SHOPIFY_ACCESS_TOKEN) {
    console.error("❌ Variables d'environnement Shopify manquantes");
    return res.status(500).json({
      status: 'error',
      message: 'Configuration serveur invalide'
    });
  }

  // ⭐ LE CORRECTIF CLÉ ⭐
  // On répond à Shopify TOUT DE SUITE, avant de télécharger ou traiter
  // la moindre image. C'est ça qui empêche Shopify de considérer le
  // webhook comme "en échec" après 5 secondes et de le redéclencher —
  // ce qui, avec le traitement séquentiel de plusieurs images, créait
  // des exécutions concurrentes traitant chacune toutes les images
  // (d'où le x2, x3... au carré observé).
  //
  // Le vrai traitement continue ensuite en arrière-plan via waitUntil,
  // qui garde la fonction en vie après la réponse jusqu'à ce que le
  // travail soit terminé (dans la limite de maxDuration ci-dessus).
  res.status(200).json({
    status: 'accepted',
    message: `Traitement des images lancé pour ${productTitle}`,
    product_id: productId
  });

  waitUntil(
    processProductImages({
      shopUrl: SHOPIFY_SHOP_URL,
      accessToken: SHOPIFY_ACCESS_TOKEN,
      productId,
      productTitle
    })
  );
}

/**
 * Traite toutes les images non-encadrées d'un produit. Exécuté en
 * arrière-plan après que la réponse HTTP a déjà été envoyée à Shopify.
 */
async function processProductImages({ shopUrl, accessToken, productId, productTitle }) {
  try {
    // On relit l'état RÉEL et actuel des images depuis Shopify plutôt
    // que de se fier au payload du webhook (qui, en cas de
    // redélivraison légitime malgré tout, contiendrait toujours les
    // dimensions d'origine non-encadrées).
    const currentImages = await getProductImages(shopUrl, accessToken, productId);

    if (!currentImages || currentImages.length === 0) {
      console.log(`Aucune image à traiter pour le produit "${productTitle}"`);
      return;
    }

    const imagesToProcess = currentImages.filter((img) => !isAlreadyProcessed(img));
    const skippedCount = currentImages.length - imagesToProcess.length;

    if (skippedCount > 0) {
      console.log(`⏭️ ${skippedCount} image(s) déjà encadrée(s), ignorée(s)`);
    }

    if (imagesToProcess.length === 0) {
      console.log('Toutes les images sont déjà traitées, rien à faire');
      return;
    }

    console.log(`🖼️ Traitement séquentiel de ${imagesToProcess.length} image(s)`);

    // Séquentiel : delete+create fait deux appels API par image, et le
    // REST Admin API de Shopify limite le débit à environ 2
    // requêtes/seconde.
    let processedCount = 0;

    for (const imageData of imagesToProcess) {
      try {
        const success = await processOneImage(imageData, {
          shopUrl,
          accessToken,
          productId,
          productTitle
        });
        if (success) processedCount++;
      } catch (error) {
        console.error(`❌ Erreur sur l'image ${imageData.src}:`, error.message);
      }
      await sleep(RATE_LIMIT_DELAY_MS);
    }

    console.log(
      `✅ Traitement terminé pour "${productTitle}": ${processedCount}/${imagesToProcess.length} image(s) traitée(s), ${skippedCount} ignorée(s)`
    );
  } catch (error) {
    console.error(`❌ Erreur traitement arrière-plan pour le produit ${productId}:`, error);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Une image est considérée comme déjà traitée si elle a déjà les
 * dimensions du cadre final.
 */
function isAlreadyProcessed(imageData) {
  return (
    imageData.width === FRAME_SIZE.width &&
    imageData.height === FRAME_SIZE.height
  );
}

/**
 * Récupère l'état ACTUEL des images d'un produit directement depuis
 * Shopify.
 *
 * Juste après un événement products/create, il arrive que le produit
 * ne soit pas encore lisible en GET pendant une courte fenêtre
 * (latence de cohérence interne à Shopify) — l'API renvoie alors un
 * 404 "Invalid Product" alors que le produit existe bel et bien. On
 * réessaie donc automatiquement quelques fois avant d'abandonner.
 */
async function getProductImages(shopUrl, accessToken, productId, attempt = 1) {
  const MAX_ATTEMPTS = 5;
  const RETRY_DELAY_MS = 1500;

  const response = await fetch(
    `https://${shopUrl}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/images.json`,
    {
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json'
      }
    }
  );

  if (response.status === 404 && attempt < MAX_ATTEMPTS) {
    console.log(
      `Produit ${productId} pas encore disponible en lecture (tentative ${attempt}/${MAX_ATTEMPTS}), nouvelle tentative dans ${RETRY_DELAY_MS}ms`
    );
    await sleep(RETRY_DELAY_MS);
    return getProductImages(shopUrl, accessToken, productId, attempt + 1);
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Impossible de récupérer les images du produit (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  return data.images || [];
}

/**
 * Télécharge l'image, l'encadre, puis remplace l'image d'origine par
 * delete + create (le contenu binaire d'une image Shopify ne peut pas
 * être remplacé via un simple PUT).
 *
 * La position et le texte alt d'origine sont repris pour ne pas
 * perturber l'ordre de la galerie du produit.
 */
async function processOneImage(imageData, { shopUrl, accessToken, productId, productTitle }) {
  console.log(`Traitement de l'image: ${imageData.src}`);

  const imageResponse = await fetch(imageData.src);
  if (!imageResponse.ok) {
    // Si l'image a déjà été supprimée par un traitement précédent
    // (redélivraison résiduelle, edge case rare), le téléchargement
    // échoue en 404 : on ignore proprement plutôt que de dupliquer.
    if (imageResponse.status === 404) {
      console.log(`Image déjà supprimée/remplacée entre-temps, on ignore: ${imageData.src}`);
      return false;
    }
    throw new Error(`Erreur téléchargement (${imageResponse.status}): ${imageData.src}`);
  }

  const imageBuffer = await imageResponse.arrayBuffer();
  const originalImage = Buffer.from(imageBuffer);

  const framedImage = await processImageWithFrame(originalImage, FRAME_SIZE, MAX_IMAGE_SIZE);

  // 1. Supprimer l'image d'origine — et VÉRIFIER que ça a réussi avant
  //    de continuer.
  const deleteSuccess = await deleteShopifyImage(shopUrl, accessToken, productId, imageData.id);
  if (!deleteSuccess) {
    throw new Error(`Échec de la suppression de l'image ${imageData.id}, traitement annulé pour cette image`);
  }

  // 2. Créer la nouvelle image encadrée, à la même position, avec le
  //    même texte alternatif que l'originale.
  const uploadSuccess = await uploadToShopify(
    framedImage,
    shopUrl,
    accessToken,
    productId,
    imageData.alt || `Image traitée - ${productTitle}`,
    imageData.position
  );

  if (!uploadSuccess) {
    console.error(
      `⚠️ ATTENTION: l'image originale ${imageData.id} a été supprimée mais la nouvelle n'a pas pu être créée. Produit ${productId} à vérifier manuellement.`
    );
    throw new Error(`Échec de la création de la nouvelle image pour ${imageData.id}`);
  }

  console.log(`✅ Image ${imageData.id} remplacée avec succès`);
  return true;
}

/**
 * Redimensionne l'image originale et la centre dans un cadre blanc de
 * FRAME_SIZE.
 */
async function processImageWithFrame(imageBuffer, frameSize, maxImageSize) {
  const { width: originalWidth, height: originalHeight } = await sharp(imageBuffer).metadata();

  const resizeOptions =
    originalHeight > originalWidth
      ? { height: maxImageSize, fit: 'inside', withoutEnlargement: true }
      : { width: maxImageSize, fit: 'inside', withoutEnlargement: true };

  console.log(`Image originale: ${originalWidth}x${originalHeight}`);

  const resizedImage = await sharp(imageBuffer).resize(resizeOptions).toBuffer();
  const { width: resizedWidth, height: resizedHeight } = await sharp(resizedImage).metadata();

  console.log(`Image redimensionnée: ${resizedWidth}x${resizedHeight}`);

  const left = Math.floor((frameSize.width - resizedWidth) / 2);
  const top = Math.floor((frameSize.height - resizedHeight) / 2);

  const framedImage = await sharp({
    create: {
      width: frameSize.width,
      height: frameSize.height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 }
    }
  })
    .composite([{ input: resizedImage, left, top }])
    .jpeg({ quality: 90 })
    .toBuffer();

  console.log(`Cadre final: ${frameSize.width}x${frameSize.height}`);

  return framedImage;
}

/**
 * Supprime une image de Shopify. Renvoie true seulement si Shopify a
 * confirmé la suppression (2xx).
 */
async function deleteShopifyImage(shopUrl, accessToken, productId, imageId) {
  try {
    const response = await fetch(
      `https://${shopUrl}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/images/${imageId}.json`,
      {
        method: 'DELETE',
        headers: {
          'X-Shopify-Access-Token': accessToken,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Erreur suppression image ${imageId}:`, errorText);
      return false;
    }

    console.log(`Image ${imageId} supprimée`);
    return true;
  } catch (error) {
    console.error('Erreur suppression image:', error);
    return false;
  }
}

/**
 * Upload une nouvelle image vers Shopify, à la position d'origine.
 */
async function uploadToShopify(imageBuffer, shopUrl, accessToken, productId, altText, position) {
  try {
    const base64Image = imageBuffer.toString('base64');

    const requestBody = {
      image: {
        attachment: base64Image,
        alt: altText,
        ...(position ? { position } : {})
      }
    };

    const response = await fetch(
      `https://${shopUrl}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/images.json`,
      {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': accessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Erreur upload Shopify:', errorText);
      return false;
    }

    const result = await response.json();
    console.log('Image uploadée avec succès:', result.image.id);
    return true;
  } catch (error) {
    console.error('Erreur upload:', error);
    return false;
  }
}
