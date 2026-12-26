'use strict';

const SHOP_CATALOG = Object.freeze([
  Object.freeze({ id: 'neon', name: 'Cyberpunk Neón', price: 200, category: 'banner', description: 'Estilo nocturno de alta tecnología para tu perfil.', css: 'linear-gradient(120deg,#0f2027,#203a43,#2c5364)' }),
  Object.freeze({ id: 'gold', name: 'Oro de Élite', price: 350, category: 'banner', description: 'Brillo metálico dorado para supervivientes legendarios.', css: 'linear-gradient(120deg,#5a3f11,#c59b27,#f6d365)' }),
  Object.freeze({ id: 'crimson', name: 'Carmesí Radioactivo', price: 250, category: 'banner', description: 'Rojo vivo con textura de advertencia biológica.', css: 'linear-gradient(120deg,#430d0d,#8f1d1d,#e52d27)' }),
  Object.freeze({ id: 'toxic', name: 'Zona Biohazard', price: 180, category: 'banner', description: 'Verde militar con residuos tóxicos.', css: 'linear-gradient(120deg,#1d2b12,#6f9c2a)' }),
  Object.freeze({ id: 'void', name: 'Vacío Cósmico', price: 400, category: 'banner', description: 'Fondo oscuro con gradiente nebulosa profunda.', css: 'linear-gradient(120deg,#090a0f,#1b1f3a,#4c2b64)' }),
  Object.freeze({ id: 'ice', name: 'Escarcha Polar', price: 180, category: 'banner', description: 'Hielo glacial para un perfil gélido y táctico.', css: 'linear-gradient(120deg,#122430,#5f8fa8)' }),
  Object.freeze({ id: 'nv', name: 'Mira nocturna 3×', price: 350, category: 'gear', description: 'Desbloqueo de mira nocturna.', css: null }),
  Object.freeze({ id: 'sup', name: 'Silenciador universal', price: 250, category: 'gear', description: 'Desbloqueo del silenciador universal.', css: null })
]);

const SHOP_PRICES = Object.freeze(Object.fromEntries(SHOP_CATALOG.map((item) => [item.id, item.price])));
const SHOP_BANNERS = new Set(['default', ...SHOP_CATALOG.filter((item) => item.category === 'banner').map((item) => item.id)]);

function getPublicShopCatalog() {
  return SHOP_CATALOG.map(({ id, name, price, category, description, css }) => ({
    id, name, price, category, description, css
  }));
}

module.exports = { SHOP_CATALOG, SHOP_PRICES, SHOP_BANNERS, getPublicShopCatalog };
