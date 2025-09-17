// api/webhook-product-create.js
const sharp = require('sharp');

export default async function handler(req, res) {
  // Vérifier que c'est bien un POST
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const productData = req.body;
    const productTitle = productData.title || 'Sans titre';
    const productId = productData.id;

    console.log(`🆕 Nouveau produit créé: "${productTitle}" (ID: ${productId})`);

    // Vérifier s'il y a des images à traiter
    if (!productData.images || productData.images.length === 0) {
      console.log(`Aucune image à traiter pour le produit "${productTitle}"`);
      return res.status(200).json({
        status: 'success',
        message: 'Produit créé sans images à traiter'
      });
    }

    // Configuration
    const SHOPIFY_SHOP_URL = process.env.SHOPIFY_SHOP_URL;
    const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
    const FRAME_SIZE = { width: 2048, height: 2048 };
    const MAX_IMAGE_SIZE = 1800;

    console.log(`🖼️ Début du traitement de ${productData.images.length} image(s)`);

    let processedCount = 0;

    // Traiter chaque image
    for (const imageData of productData.images) {
      try {
        console.log(`Traitement de l'image: ${imageData.src}`);

        // Télécharger l'image originale
        const imageResponse = await fetch(imageData.src);
        if (!imageResponse.ok) {
          throw new Error(`Erreur téléchargement: ${imageResponse.status}`);
        }

        const imageBuffer = await imageResponse.arrayBuffer();
        const originalImage = Buffer.from(imageBuffer);

        // Traiter l'image avec Sharp
        const processedImage = await processImageWithFrame(
          originalImage,
          FRAME_SIZE,
          MAX_IMAGE_SIZE
        );

        // Supprimer l'ancienne image de Shopify
        await deleteShopifyImage(
          SHOPIFY_SHOP_URL,
          SHOPIFY_ACCESS_TOKEN,
          productId,
          imageData.id
        );

        // Upload la nouvelle image
        const uploadSuccess = await uploadToShopify(
          processedImage,
          SHOPIFY_SHOP_URL,
          SHOPIFY_ACCESS_TOKEN,
          productId,
          imageData.alt || `Image traitée - ${productTitle}`
        );

        if (uploadSuccess) {
          processedCount++;
          console.log(`✅ Image traitée avec succès`);
        } else {
          console.log(`❌ Erreur lors de l'upload`);
        }

      } catch (error) {
        console.error(`❌ Erreur traitement image ${imageData.src}:`, error.message);
        continue; // Continuer avec l'image suivante
      }
    }

    console.log(`✅ Traitement terminé: ${processedCount}/${productData.images.length} images`);

    return res.status(200).json({
      status: 'success',
      message: `Images traitées avec succès pour ${productTitle}`,
      product_id: productId,
      processed_images: processedCount,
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
 * Traite l'image : redimensionne et ajoute un cadre
 */
async function processImageWithFrame(imageBuffer, frameSize, maxImageSize) {
  try {
    // Obtenir les dimensions originales de l'image
    const { width: originalWidth, height: originalHeight } = await sharp(imageBuffer).metadata();
    
    let resizeOptions;
    
    // Déterminer la stratégie de redimensionnement
    if (originalHeight > originalWidth) {
      // Image portrait : height = 1800, garde les proportions
      resizeOptions = {
        height: maxImageSize,
        fit: 'inside',
        withoutEnlargement: true
      };
    } else {
      // Image paysage ou carrée : width = 1800, garde les proportions
      resizeOptions = {
        width: maxImageSize,
        fit: 'inside',
        withoutEnlargement: true
      };
    }

    console.log(`Image originale: ${originalWidth}x${originalHeight}`);
    console.log(`Redimensionnement: ${originalHeight > originalWidth ? 'Portrait (H=1800)' : 'Paysage (W=1800)'}`);

    // Redimensionner l'image
    const resizedImage = await sharp(imageBuffer)
      .resize(resizeOptions)
      .toBuffer();

    // Obtenir les nouvelles dimensions
    const { width: resizedWidth, height: resizedHeight } = await sharp(resizedImage).metadata();
    
    console.log(`Image redimensionnée: ${resizedWidth}x${resizedHeight}`);

    // Calculer la position pour centrer l'image dans le cadre 2048x2048
    const left = Math.floor((frameSize.width - resizedWidth) / 2);
    const top = Math.floor((frameSize.height - resizedHeight) / 2);

    console.log(`Position dans le cadre: left=${left}, top=${top}`);

    // Créer le cadre final avec l'image centrée
    const framedImage = await sharp({
      create: {
        width: frameSize.width,
        height: frameSize.height,
        channels: 3,
        background: { r: 255, g: 255, b: 255 } // Fond blanc
      }
    })
    .composite([
      {
        input: resizedImage,
        left: left,
        top: top
      }
    ])
    .jpeg({ quality: 90 })
    .toBuffer();

    console.log(`Cadre final: ${frameSize.width}x${frameSize.height}`);

    return framedImage;

  } catch (error) {
    console.error('Erreur traitement image:', error);
    throw error;
  }
}

/**
 * Supprime une image de Shopify
 */
async function deleteShopifyImage(shopUrl, accessToken, productId, imageId) {
  try {
    const response = await fetch(
      `https://${shopUrl}/admin/api/2023-10/products/${productId}/images/${imageId}.json`,
      {
        method: 'DELETE',
        headers: {
          'X-Shopify-Access-Token': accessToken,
          'Content-Type': 'application/json'
        }
      }
    );

    return response.ok;
  } catch (error) {
    console.error('Erreur suppression image:', error);
    return false;
  }
}

/**
 * Upload une image vers Shopify
 */
async function uploadToShopify(imageBuffer, shopUrl, accessToken, productId, altText) {
  try {
    // Convertir le buffer en base64
    const base64Image = imageBuffer.toString('base64');

    const requestBody = {
      image: {
        attachment: base64Image,
        alt: altText,
        position: 1
      }
    };

    const response = await fetch(
      `https://${shopUrl}/admin/api/2023-10/products/${productId}/images.json`,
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



// // api/webhook-product-create.js
// const sharp = require('sharp');

// export default async function handler(req, res) {
//   // Vérifier que c'est bien un POST
//   if (req.method !== 'POST') {
//     return res.status(405).json({ error: 'Method not allowed' });
//   }

//   try {
//     const productData = req.body;
//     const productTitle = productData.title || 'Sans titre';
//     const productId = productData.id;

//     console.log(`🆕 Nouveau produit créé: "${productTitle}" (ID: ${productId})`);

//     // Vérifier s'il y a des images à traiter
//     if (!productData.images || productData.images.length === 0) {
//       console.log(`Aucune image à traiter pour le produit "${productTitle}"`);
//       return res.status(200).json({
//         status: 'success',
//         message: 'Produit créé sans images à traiter'
//       });
//     }

//     // Configuration
//     const SHOPIFY_SHOP_URL = process.env.SHOPIFY_SHOP_URL;
//     const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
//     const FRAME_SIZE = { width: 800, height: 800 };
//     const FRAME_BORDER = 50;

//     console.log(`🖼️ Début du traitement de ${productData.images.length} image(s)`);

//     let processedCount = 0;

//     // Traiter chaque image
//     for (const imageData of productData.images) {
//       try {
//         console.log(`Traitement de l'image: ${imageData.src}`);

//         // Télécharger l'image originale
//         const imageResponse = await fetch(imageData.src);
//         if (!imageResponse.ok) {
//           throw new Error(`Erreur téléchargement: ${imageResponse.status}`);
//         }

//         const imageBuffer = await imageResponse.arrayBuffer();
//         const originalImage = Buffer.from(imageBuffer);

//         // Traiter l'image avec Sharp
//         const processedImage = await processImageWithFrame(
//           originalImage,
//           FRAME_SIZE,
//           FRAME_BORDER
//         );

//         // Supprimer l'ancienne image de Shopify
//         await deleteShopifyImage(
//           SHOPIFY_SHOP_URL,
//           SHOPIFY_ACCESS_TOKEN,
//           productId,
//           imageData.id
//         );

//         // Upload la nouvelle image
//         const uploadSuccess = await uploadToShopify(
//           processedImage,
//           SHOPIFY_SHOP_URL,
//           SHOPIFY_ACCESS_TOKEN,
//           productId,
//           imageData.alt || `Image traitée - ${productTitle}`
//         );

//         if (uploadSuccess) {
//           processedCount++;
//           console.log(`✅ Image traitée avec succès`);
//         } else {
//           console.log(`❌ Erreur lors de l'upload`);
//         }

//       } catch (error) {
//         console.error(`❌ Erreur traitement image ${imageData.src}:`, error.message);
//         continue; // Continuer avec l'image suivante
//       }
//     }

//     console.log(`✅ Traitement terminé: ${processedCount}/${productData.images.length} images`);

//     return res.status(200).json({
//       status: 'success',
//       message: `Images traitées avec succès pour ${productTitle}`,
//       product_id: productId,
//       processed_images: processedCount,
//       total_images: productData.images.length
//     });

//   } catch (error) {
//     console.error('❌ Erreur dans le webhook:', error);
//     return res.status(500).json({
//       status: 'error',
//       message: 'Erreur interne du serveur',
//       error: error.message
//     });
//   }
// }

// /**
//  * Traite l'image : redimensionne et ajoute un cadre
//  */
// async function processImageWithFrame(imageBuffer, frameSize, border) {
//   try {
//     // Calculer la taille maximum pour l'image dans le cadre
//     const maxWidth = frameSize.width - (border * 2);
//     const maxHeight = frameSize.height - (border * 2);

//     // Redimensionner l'image en gardant les proportions
//     const resizedImage = await sharp(imageBuffer)
//       .resize(maxWidth, maxHeight, {
//         fit: 'inside',
//         withoutEnlargement: true
//       })
//       .toBuffer();

//     // Obtenir les dimensions de l'image redimensionnée
//     const { width: resizedWidth, height: resizedHeight } = await sharp(resizedImage).metadata();

//     // Calculer la position pour centrer l'image
//     const left = Math.floor((frameSize.width - resizedWidth) / 2);
//     const top = Math.floor((frameSize.height - resizedHeight) / 2);

//     // Créer le cadre final avec l'image centrée
//     const framedImage = await sharp({
//       create: {
//         width: frameSize.width,
//         height: frameSize.height,
//         channels: 3,
//         background: { r: 255, g: 255, b: 255 } // Fond blanc
//       }
//     })
//     .composite([
//       {
//         input: resizedImage,
//         left: left,
//         top: top
//       }
//     ])
//     .jpeg({ quality: 90 })
//     .toBuffer();

//     return framedImage;

//   } catch (error) {
//     console.error('Erreur traitement image:', error);
//     throw error;
//   }
// }

// /**
//  * Supprime une image de Shopify
//  */
// async function deleteShopifyImage(shopUrl, accessToken, productId, imageId) {
//   try {
//     const response = await fetch(
//       `https://${shopUrl}/admin/api/2023-10/products/${productId}/images/${imageId}.json`,
//       {
//         method: 'DELETE',
//         headers: {
//           'X-Shopify-Access-Token': accessToken,
//           'Content-Type': 'application/json'
//         }
//       }
//     );

//     return response.ok;
//   } catch (error) {
//     console.error('Erreur suppression image:', error);
//     return false;
//   }
// }

// /**
//  * Upload une image vers Shopify
//  */
// async function uploadToShopify(imageBuffer, shopUrl, accessToken, productId, altText) {
//   try {
//     // Convertir le buffer en base64
//     const base64Image = imageBuffer.toString('base64');

//     const requestBody = {
//       image: {
//         attachment: base64Image,
//         alt: altText,
//         position: 1
//       }
//     };

//     const response = await fetch(
//       `https://${shopUrl}/admin/api/2023-10/products/${productId}/images.json`,
//       {
//         method: 'POST',
//         headers: {
//           'X-Shopify-Access-Token': accessToken,
//           'Content-Type': 'application/json'
//         },
//         body: JSON.stringify(requestBody)
//       }
//     );

//     if (!response.ok) {
//       const errorText = await response.text();
//       console.error('Erreur upload Shopify:', errorText);
//       return false;
//     }

//     const result = await response.json();
//     console.log('Image uploadée avec succès:', result.image.id);
//     return true;

//   } catch (error) {
//     console.error('Erreur upload:', error);
//     return false;
//   }
// }