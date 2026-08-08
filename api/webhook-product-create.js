// api/webhook-product-create.js
const sharp = require('sharp');

const FRAME_SIZE = { width: 2048, height: 2048 };
const MAX_IMAGE_SIZE = 1800;
const SHOPIFY_API_VERSION = '2023-10';
const RATE_LIMIT_DELAY_MS = 600; // ~2 req/s max côté REST Shopify

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const productData = req.body;
    const productTitle = productData.title || 'Sans titre';
    const productId = productData.id;

    console.log(`🆕 Webhook reçu pour: "${productTitle}" (ID: ${productId})`);

    const SHOPIFY_SHOP_URL = process.env.SHOPIFY_SHOP_URL;
    const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

    if (!SHOPIFY_SHOP_URL || !SHOPIFY_ACCESS_TOKEN) {
      console.error("❌ Variables d'environnement Shopify manquantes");
      return res.status(500).json({
        status: 'error',
        message: 'Configuration serveur invalide'
      });
    }

    // IMPORTANT : on ne se fie PAS aux images contenues dans le payload
    // du webhook. Shopify garantit une livraison "au moins une fois" et
    // peut redélivrer le même événement plusieurs fois — avec, à chaque
    // fois, EXACTEMENT le même payload (donc les mêmes dimensions
    // d'origine, même si le traitement a déjà réussi entre-temps). Se
    // baser sur le payload pour savoir "est-ce déjà traité ?" ne
    // fonctionne donc pas de façon fiable.
    //
    // À la place, on relit l'état RÉEL et actuel des images du produit
    // directement depuis Shopify. Comme ça, si l'événement est
    // redélivré après un traitement réussi, on voit les vraies
    // dimensions à jour (2048x2048) et on ignore ces images — quel que
    // soit le nombre de redélivraisons.
    const currentImages = await getProductImages(SHOPIFY_SHOP_URL, SHOPIFY_ACCESS_TOKEN, productId);

    if (!currentImages || currentImages.length === 0) {
      console.log(`Aucune image à traiter pour le produit "${productTitle}"`);
      return res.status(200).json({
        status: 'success',
        message: 'Produit sans images à traiter'
      });
    }

    const imagesToProcess = currentImages.filter((img) => !isAlreadyProcessed(img));
    const skippedCount = currentImages.length - imagesToProcess.length;

    if (skippedCount > 0) {
      console.log(`⏭️ ${skippedCount} image(s) déjà encadrée(s), ignorée(s)`);
    }

    if (imagesToProcess.length === 0) {
      console.log('Toutes les images sont déjà traitées, rien à faire');
      return res.status(200).json({
        status: 'success',
        message: 'Toutes les images étaient déjà traitées',
        processed_images: 0,
        skipped_images: skippedCount,
        total_images: currentImages.length
      });
    }

    console.log(`🖼️ Traitement séquentiel de ${imagesToProcess.length} image(s)`);

    // Traitement séquentiel : delete+create fait deux appels API par
    // image, et le REST Admin API de Shopify limite le débit à environ
    // 2 requêtes/seconde. Un traitement en parallèle sur plusieurs
    // images ferait courir le risque de 429 (rate limit) ou d'appels
    // delete/create qui se chevauchent entre deux images différentes.
    let processedCount = 0;
    const errors = [];

    for (const imageData of imagesToProcess) {
      try {
        const success = await processOneImage(imageData, {
          shopUrl: SHOPIFY_SHOP_URL,
          accessToken: SHOPIFY_ACCESS_TOKEN,
          productId,
          productTitle
        });
        if (success) processedCount++;
      } catch (error) {
        console.error(`❌ Erreur sur l'image ${imageData.src}:`, error.message);
        errors.push({ src: imageData.src, error: error.message });
      }
      await sleep(RATE_LIMIT_DELAY_MS);
    }

    console.log(
      `✅ Traitement terminé: ${processedCount}/${imagesToProcess.length} image(s) traitée(s), ${skippedCount} ignorée(s)`
    );

    return res.status(200).json({
      status: errors.length === 0 ? 'success' : 'partial_success',
      message: `Images traitées pour ${productTitle}`,
      product_id: productId,
      processed_images: processedCount,
      skipped_images: skippedCount,
      total_images: currentImages.length,
      errors: errors.length > 0 ? errors : undefined
    });
  } catch (error) {
    console.error('❌ Erreur dans le webhook:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Erreur interne du serveur',
      error: error.message
    });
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
 * Shopify (et non depuis le payload du webhook, qui peut être un
 * doublon d'un événement déjà traité).
 */
async function getProductImages(shopUrl, accessToken, productId) {
  const response = await fetch(
    `https://${shopUrl}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/images.json`,
    {
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json'
      }
    }
  );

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
 * être remplacé via un simple PUT — c'est documenté et confirmé par
 * Shopify : il faut supprimer puis recréer).
 *
 * La position et le texte alt d'origine sont repris pour ne pas
 * perturber l'ordre de la galerie du produit.
 */
async function processOneImage(imageData, { shopUrl, accessToken, productId, productTitle }) {
  console.log(`Traitement de l'image: ${imageData.src}`);

  const imageResponse = await fetch(imageData.src);
  if (!imageResponse.ok) {
    // Si l'image a déjà été supprimée par un traitement précédent
    // (ex: redélivraison tardive d'un webhook déjà traité), le
    // téléchargement échoue en 404. On ne considère pas ça comme une
    // vraie erreur à investiguer : on log et on passe simplement à la
    // suite, sans rien dupliquer.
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
  //    de continuer. Si le delete échoue, on s'arrête là : mieux vaut
  //    laisser l'image originale intacte que de risquer un doublon.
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
    // L'originale est déjà supprimée à ce stade : on log fort, car
    // c'est le seul cas où le produit peut se retrouver avec une image
    // en moins. Ça doit être investigué manuellement plutôt que
    // ré-essayé automatiquement (pour ne pas risquer de dupliquer si
    // l'upload a en fait partiellement réussi côté Shopify).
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
