// api/webhook-product-create.js
const sharp = require('sharp');

const FRAME_SIZE = { width: 2048, height: 2048 };
const MAX_IMAGE_SIZE = 1800;
const SHOPIFY_API_VERSION = '2023-10';

export default async function handler(req, res) {
  // Vérifier que c'est bien un POST
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const productData = req.body;
    const productTitle = productData.title || 'Sans titre';
    const productId = productData.id;

    console.log(`🆕 Webhook reçu pour: "${productTitle}" (ID: ${productId})`);

    // Vérifier s'il y a des images à traiter
    if (!productData.images || productData.images.length === 0) {
      console.log(`Aucune image à traiter pour le produit "${productTitle}"`);
      return res.status(200).json({
        status: 'success',
        message: 'Produit créé sans images à traiter'
      });
    }

    const SHOPIFY_SHOP_URL = process.env.SHOPIFY_SHOP_URL;
    const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

    if (!SHOPIFY_SHOP_URL || !SHOPIFY_ACCESS_TOKEN) {
      console.error('❌ Variables d\'environnement Shopify manquantes');
      return res.status(500).json({
        status: 'error',
        message: 'Configuration serveur invalide'
      });
    }

    // Ne garder que les images qui ne sont PAS déjà encadrées.
    // C'est ce qui rend le handler idempotent : si Shopify renvoie le
    // même webhook (retry après timeout, double déclenchement, etc.),
    // les images déjà traitées sont simplement ignorées au lieu d'être
    // ré-encadrées et dupliquées.
    const imagesToProcess = productData.images.filter(
      (imageData) => !isAlreadyProcessed(imageData)
    );

    const skippedCount = productData.images.length - imagesToProcess.length;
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
        total_images: productData.images.length
      });
    }

    console.log(`🖼️ Traitement de ${imagesToProcess.length} image(s) en parallèle`);

    // Traitement en parallèle plutôt qu'en série pour rester sous le
    // timeout webhook de Shopify (5s). Promise.allSettled garantit qu'une
    // image en erreur n'interrompt pas le traitement des autres.
    const results = await Promise.allSettled(
      imagesToProcess.map((imageData) =>
        processOneImage(imageData, {
          shopUrl: SHOPIFY_SHOP_URL,
          accessToken: SHOPIFY_ACCESS_TOKEN,
          productId,
          productTitle
        })
      )
    );

    const processedCount = results.filter(
      (r) => r.status === 'fulfilled' && r.value === true
    ).length;

    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        console.error(
          `❌ Erreur sur l'image ${imagesToProcess[i].src}:`,
          r.reason?.message || r.reason
        );
      }
    });

    console.log(
      `✅ Traitement terminé: ${processedCount}/${imagesToProcess.length} image(s) mise(s) à jour, ${skippedCount} ignorée(s)`
    );

    return res.status(200).json({
      status: 'success',
      message: `Images traitées pour ${productTitle}`,
      product_id: productId,
      processed_images: processedCount,
      skipped_images: skippedCount,
      total_images: productData.images.length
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

/**
 * Une image est considérée comme déjà traitée si elle a déjà les
 * dimensions du cadre final. Shopify renvoie width/height dans le
 * payload webhook, donc pas besoin de retélécharger l'image pour
 * vérifier.
 */
function isAlreadyProcessed(imageData) {
  return (
    imageData.width === FRAME_SIZE.width &&
    imageData.height === FRAME_SIZE.height
  );
}

/**
 * Télécharge, encadre, puis met à jour une image existante EN PLACE
 * (PUT sur son image_id). On ne supprime plus l'image originale pour
 * ensuite en recréer une nouvelle : ça évite la fenêtre pendant
 * laquelle l'originale ET la version recadrée coexistent (ou, en cas
 * d'échec du delete, restent toutes les deux définitivement).
 */
async function processOneImage(imageData, { shopUrl, accessToken, productId, productTitle }) {
  console.log(`Traitement de l'image: ${imageData.src}`);

  // Télécharger l'image originale
  const imageResponse = await fetch(imageData.src);
  if (!imageResponse.ok) {
    throw new Error(`Erreur téléchargement (${imageResponse.status}): ${imageData.src}`);
  }
  const imageBuffer = await imageResponse.arrayBuffer();
  const originalImage = Buffer.from(imageBuffer);

  // Recadrer/encadrer l'image
  const framedImage = await processImageWithFrame(
    originalImage,
    FRAME_SIZE,
    MAX_IMAGE_SIZE
  );

  // Mettre à jour l'image existante en place (même image_id conservé)
  const updateSuccess = await updateShopifyImageInPlace(
    shopUrl,
    accessToken,
    productId,
    imageData.id,
    framedImage,
    imageData.alt || `Image traitée - ${productTitle}`
  );

  if (!updateSuccess) {
    throw new Error(`Échec de la mise à jour Shopify pour l'image ${imageData.id}`);
  }

  console.log(`✅ Image ${imageData.id} mise à jour avec succès`);
  return true;
}

/**
 * Redimensionne l'image originale et la centre dans un cadre blanc
 * de FRAME_SIZE.
 */
async function processImageWithFrame(imageBuffer, frameSize, maxImageSize) {
  const { width: originalWidth, height: originalHeight } = await sharp(imageBuffer).metadata();

  const resizeOptions =
    originalHeight > originalWidth
      ? { height: maxImageSize, fit: 'inside', withoutEnlargement: true }
      : { width: maxImageSize, fit: 'inside', withoutEnlargement: true };

  console.log(`Image originale: ${originalWidth}x${originalHeight}`);
  console.log(
    `Redimensionnement: ${originalHeight > originalWidth ? 'Portrait (H=' + maxImageSize + ')' : 'Paysage (W=' + maxImageSize + ')'}`
  );

  const resizedImage = await sharp(imageBuffer).resize(resizeOptions).toBuffer();
  const { width: resizedWidth, height: resizedHeight } = await sharp(resizedImage).metadata();

  console.log(`Image redimensionnée: ${resizedWidth}x${resizedHeight}`);

  const left = Math.floor((frameSize.width - resizedWidth) / 2);
  const top = Math.floor((frameSize.height - resizedHeight) / 2);

  console.log(`Position dans le cadre: left=${left}, top=${top}`);

  const framedImage = await sharp({
    create: {
      width: frameSize.width,
      height: frameSize.height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 } // Fond blanc
    }
  })
    .composite([{ input: resizedImage, left, top }])
    .jpeg({ quality: 90 })
    .toBuffer();

  console.log(`Cadre final: ${frameSize.width}x${frameSize.height}`);

  return framedImage;
}

/**
 * Met à jour une image existante sur Shopify via PUT (au lieu de
 * DELETE + POST). Conserve le même image_id, ce qui évite toute
 * fenêtre de duplication.
 */
async function updateShopifyImageInPlace(shopUrl, accessToken, productId, imageId, imageBuffer, altText) {
  try {
    const base64Image = imageBuffer.toString('base64');

    const requestBody = {
      image: {
        id: imageId,
        attachment: base64Image,
        alt: altText
      }
    };

    const response = await fetch(
      `https://${shopUrl}/admin/api/${SHOPIFY_API_VERSION}/products/${productId}/images/${imageId}.json`,
      {
        method: 'PUT',
        headers: {
          'X-Shopify-Access-Token': accessToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.error('Erreur update Shopify:', errorText);
      return false;
    }

    const result = await response.json();
    console.log('Image mise à jour avec succès:', result.image.id);
    return true;
  } catch (error) {
    console.error('Erreur update:', error);
    return false;
  }
}
