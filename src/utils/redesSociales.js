// Redes admitidas en la categoría «Redes sociales» de noticias y sus dominios.
// Debe coincidir con src/config/redesNoticias.ts del front.
const REDES = {
  facebook: { nombre: "Facebook", dominios: ["facebook.com", "fb.com", "fb.watch"] },
  instagram: { nombre: "Instagram", dominios: ["instagram.com"] },
  tiktok: { nombre: "TikTok", dominios: ["tiktok.com"] },
  youtube: { nombre: "YouTube", dominios: ["youtube.com", "youtu.be"] },
  x: { nombre: "X (Twitter)", dominios: ["x.com", "twitter.com"] },
  linkedin: { nombre: "LinkedIn", dominios: ["linkedin.com", "lnkd.in"] },
  whatsapp: { nombre: "WhatsApp", dominios: ["whatsapp.com", "wa.me"] },
  flickr: { nombre: "Flickr", dominios: ["flickr.com", "flic.kr"] },
};

function validarRedSocial(data, ErrorServicio) {
  const id = typeof data.red_social === "string" ? data.red_social : "";
  const red = Object.hasOwn(REDES, id) ? REDES[id] : null;
  if (!red) throw new ErrorServicio("Selecciona la red social.");
  const valor = typeof data.red_url === "string" ? data.red_url.trim() : "";
  let url;
  try { url = new URL(valor); } catch { throw new ErrorServicio("Introduce el enlace de la red social."); }
  const host = url.hostname.toLowerCase();
  if (valor.length > 500 || !["https:", "http:"].includes(url.protocol)
    || !red.dominios.some((d) => host === d || host.endsWith("." + d))) {
    throw new ErrorServicio(`El enlace no pertenece a ${red.nombre}.`);
  }
  return { red_social: id, red_url: valor, nombre: red.nombre };
}

module.exports = { validarRedSocial };
