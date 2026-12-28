'use strict';

const SHOP_CATALOG = Object.freeze([
  Object.freeze({ id: 'neon', name: 'Cyberpunk Neón', price: 200, category: 'banner', description: 'Estilo nocturno de alta tecnología para tu perfil.', css: 'url(assets/banners/img02.jpg) center/cover no-repeat' }),
  Object.freeze({ id: 'gold', name: 'Oro de Élite', price: 350, category: 'banner', description: 'Brillo metálico dorado para supervivientes legendarios.', css: 'url(assets/banners/img03.jpg) center/cover no-repeat' }),
  Object.freeze({ id: 'crimson', name: 'Carmesí Radioactivo', price: 250, category: 'banner', description: 'Rojo vivo con textura de advertencia biológica.', css: 'url(assets/banners/img04.jpg) center/cover no-repeat' }),
  Object.freeze({ id: 'toxic', name: 'Zona Biohazard', price: 180, category: 'banner', description: 'Verde militar con residuos tóxicos.', css: 'url(assets/banners/img05.jpg) center/cover no-repeat' }),
  Object.freeze({ id: 'void', name: 'Vacío Cósmico', price: 400, category: 'banner', description: 'Fondo oscuro con gradiente nebulosa profunda.', css: 'url(assets/banners/img07.jpg) center/cover no-repeat' }),
  Object.freeze({ id: 'ice', name: 'Escarcha Polar', price: 180, category: 'banner', description: 'Hielo glacial para un perfil gélido y táctico.', css: 'url(assets/banners/img08.jpg) center/cover no-repeat' }),
  Object.freeze({ id: 'nv', name: 'Mira nocturna 3×', price: 350, category: 'gear', description: 'Desbloqueo de mira nocturna.', css: null }),
  Object.freeze({ id: 'sup', name: 'Silenciador universal', price: 250, category: 'gear', description: 'Desbloqueo del silenciador universal.', css: null }),
Object.freeze({ id: 'pin01', name: 'Pin 01', price: 150, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (01).', css: 'url(assets/pins/04186fe77ac17ee679e4408b4db207ef.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin02', name: 'Pin 02', price: 180, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (02).', css: 'url(assets/pins/0e24347a50e8f89a1b9a165b867edc72.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin03', name: 'Pin 03', price: 200, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (03).', css: 'url(assets/pins/15ce58fe2936da9697804865893b75f5.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin04', name: 'Pin 04', price: 220, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (04).', css: 'url(assets/pins/188fb711bfdfec8b7b924ee7b6943da8.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin05', name: 'Pin 05', price: 150, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (05).', css: 'url(assets/pins/272e0fdb1a64de9493fe71bdb78837bf.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin06', name: 'Pin 06', price: 180, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (06).', css: 'url(assets/pins/2e57cbe5353f6731a8debf3f958e07c2.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin07', name: 'Pin 07', price: 200, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (07).', css: 'url(assets/pins/39a623a20b97d94188c6c4540fe14ecd.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin08', name: 'Pin 08', price: 220, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (08).', css: 'url(assets/pins/61963e49454608599dad68759d4ead84.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin09', name: 'Pin 09', price: 150, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (09).', css: 'url(assets/pins/62f0f4049e8541b89cb4fca127b2c4cc.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin10', name: 'Pin 10', price: 180, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (10).', css: 'url(assets/pins/6854cbb93e60d58277a69cbfc9b0ddf8.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin11', name: 'Pin 11', price: 200, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (11).', css: 'url(assets/pins/9861e5cf14604a192bba92662cd65b31.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin12', name: 'Pin 12', price: 220, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (12).', css: 'url(assets/pins/ac56e261c51596e1cf2eac3c9cb27a4b.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin13', name: 'Pin 13', price: 150, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (13).', css: 'url(assets/pins/b165441bc299788a9801e77d1940b97f.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin14', name: 'Pin 14', price: 180, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (14).', css: 'url(assets/pins/da0b1f969afd7e454317e41857b8607b.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'pin15', name: 'Pin 15', price: 200, category: 'banner', description: 'Diseño exclusivo pin para tu perfil (15).', css: 'url(assets/pins/e7a47cc5be7b4b60c2210a5036cbc26c.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr01', name: 'Banner 01', price: 200, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (01).', css: 'url(assets/banners/043173c99049c4001f6eeb2d59ff7bb7.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr02', name: 'Banner 02', price: 240, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (02).', css: 'url(assets/banners/096ce6773d3cd152bf89579fef0f1e31.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr03', name: 'Banner 03', price: 280, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (03).', css: 'url(assets/banners/16183a4c0d460702a8fe20815e673602.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr04', name: 'Banner 04', price: 320, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (04).', css: 'url(assets/banners/18303ddb424b4be3dc1ee46bdfc052ae.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr05', name: 'Banner 05', price: 350, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (05).', css: 'url(assets/banners/3725393b5d7e6d6bfccbf1f2a0eef82e.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr06', name: 'Banner 06', price: 200, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (06).', css: 'url(assets/banners/4a6b1b0660c069ac8a4197bd4e2f55fe.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr07', name: 'Banner 07', price: 240, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (07).', css: 'url(assets/banners/71d2b62a980bd82ef377c4a7eb94d213.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr08', name: 'Banner 08', price: 280, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (08).', css: 'url(assets/banners/7cba4998eeb298609e66e08f5aef35d6.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr09', name: 'Banner 09', price: 320, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (09).', css: 'url(assets/banners/91ccfe69e28806ea4c2921019deb8e5e.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr10', name: 'Banner 10', price: 350, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (10).', css: 'url(assets/banners/b7c0461aa54e43b828555d808c7ce908.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr11', name: 'Banner 11', price: 200, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (11).', css: 'url(assets/banners/c150321cd8c27063d79a40d8b020aee6.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr12', name: 'Banner 12', price: 240, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (12).', css: 'url(assets/banners/d3fd6235343053cd6cc8d76806f0f698.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr13', name: 'Banner 13', price: 280, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (13).', css: 'url(assets/banners/dd2e2e46c87549f1de41f022d674bc20.webp) center/cover no-repeat' }),
  Object.freeze({ id: 'bnr14', name: 'Banner 14', price: 320, category: 'banner', description: 'Diseño exclusivo banner para tu perfil (14).', css: 'url(assets/banners/f595688479cf14043641680a32aacb66.webp) center/cover no-repeat' })
]);

const SHOP_PRICES = Object.freeze(Object.fromEntries(SHOP_CATALOG.map((item) => [item.id, item.price])));
const SHOP_BANNERS = new Set(['default', ...SHOP_CATALOG.filter((item) => item.category === 'banner').map((item) => item.id)]);

function getPublicShopCatalog() {
  return SHOP_CATALOG.map(({ id, name, price, category, description, css }) => ({
    id, name, price, category, description, css
  }));
}

module.exports = { SHOP_CATALOG, SHOP_PRICES, SHOP_BANNERS, getPublicShopCatalog };
