// api/webhook-product-create.js

const sharp = require('sharp');

export default async function handler(req, res) {

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {

    const productData = req.body;
    const productId = productData.id;
    const productTitle = productData.title || "Sans titre";

    console.log(`Produit reçu: ${productTitle}`);

    // ⚠️ éviter boucle webhook
    if (productData.tags && productData.tags.includes("images-processed")) {
      console.log("Images déjà traitées");
      return res.status(200).end();
    }

    if (!productData.images || productData.images.length === 0) {
      console.log("Aucune image à traiter");
      return res.status(200).end();
    }

    const SHOP = process.env.SHOPIFY_SHOP_URL;
    const TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;

    const FRAME_SIZE = { width: 2048, height: 2048 };
    const MAX_IMAGE_SIZE = 1800;

    console.log(`Traitement de ${productData.images.length} images`);

    const processedImages = [];

    // 1️⃣ traiter toutes les images
    for (const imageData of productData.images) {

      try {

        const response = await fetch(imageData.src);
        const buffer = Buffer.from(await response.arrayBuffer());

        const processed = await processImageWithFrame(
          buffer,
          FRAME_SIZE,
          MAX_IMAGE_SIZE
        );

        processedImages.push({
          buffer: processed,
          alt: imageData.alt,
          position: imageData.position
        });

      } catch (error) {
        console.error("Erreur traitement image:", error);
      }

    }

    // 2️⃣ supprimer toutes les images existantes
    for (const image of productData.images) {

      await fetch(
        `https://${SHOP}/admin/api/2023-10/products/${productId}/images/${image.id}.json`,
        {
          method: "DELETE",
          headers: {
            "X-Shopify-Access-Token": TOKEN
          }
        }
      );

    }

    console.log("Anciennes images supprimées");

    // 3️⃣ uploader les nouvelles images
    for (const img of processedImages) {

      const base64 = img.buffer.toString("base64");

      await fetch(
        `https://${SHOP}/admin/api/2023-10/products/${productId}/images.json`,
        {
          method: "POST",
          headers: {
            "X-Shopify-Access-Token": TOKEN,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            image: {
              attachment: base64,
              alt: img.alt,
              position: img.position
            }
          })
        }
      );

    }

    console.log("Images uploadées");

    // 4️⃣ ajouter tag pour éviter retraitement
    await fetch(
      `https://${SHOP}/admin/api/2023-10/products/${productId}.json`,
      {
        method: "PUT",
        headers: {
          "X-Shopify-Access-Token": TOKEN,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          product: {
            id: productId,
            tags: `${productData.tags || ""}, images-processed`
          }
        })
      }
    );

    return res.status(200).json({ success: true });

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      error: "server error"
    });

  }

}


async function processImageWithFrame(buffer, frameSize, maxSize) {

  const meta = await sharp(buffer).metadata();

  const resizeOptions =
    meta.height > meta.width
      ? { height: maxSize, fit: "inside" }
      : { width: maxSize, fit: "inside" };

  const resized = await sharp(buffer)
    .resize(resizeOptions)
    .toBuffer();

  const meta2 = await sharp(resized).metadata();

  const left = Math.floor((frameSize.width - meta2.width) / 2);
  const top = Math.floor((frameSize.height - meta2.height) / 2);

  const finalImage = await sharp({
    create: {
      width: frameSize.width,
      height: frameSize.height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 }
    }
  })
    .composite([{ input: resized, left, top }])
    .jpeg({ quality: 90 })
    .toBuffer();

  return finalImage;

}
