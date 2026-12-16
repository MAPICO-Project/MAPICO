// 제품 분류표. DB와 OpenAPI도 같은 값을 사용한다.
export const GARMENT_CATEGORIES = Object.freeze(['outerwear', 'top', 'bottom', 'dress', 'shoes', 'bag', 'hat', 'accessory']);
export const SUBCATEGORIES = Object.freeze({
  top: Object.freeze(['tshirt', 'shirt', 'blouse', 'knit', 'hoodie', 'sweatshirt', 'sleeveless']),
  bottom: Object.freeze(['jeans', 'slacks', 'shorts', 'mini_skirt', 'midi_skirt', 'long_skirt']),
  dress: Object.freeze(['mini_dress', 'midi_dress', 'long_dress']),
  outerwear: Object.freeze(['jacket', 'blazer', 'coat', 'cardigan', 'padding']),
  shoes: Object.freeze(['sneakers', 'flats', 'loafers', 'heels', 'boots', 'sandals']),
  bag: Object.freeze(['shoulder_bag', 'tote_bag', 'backpack', 'crossbody_bag']),
  hat: Object.freeze(['baseball_cap', 'bucket_hat', 'beanie', 'beret', 'wide_brim_hat']),
  accessory: Object.freeze(['scarf', 'jewelry'])
});
// 사용자가 고르는 따뜻함. DB 저장 키는 attributes.user_warmth다(AI 분석의 0~1 warmth와 구분).
export const WARMTH_LEVELS = Object.freeze(['thin', 'normal', 'warm']);
export const ALL_SUBCATEGORIES = new Set(Object.values(SUBCATEGORIES).flat());

export function categorySet() { return new Set(GARMENT_CATEGORIES); }
export function subcategoryAllowed(category, subcategory) {
  return subcategory === null || (Object.hasOwn(SUBCATEGORIES, category) && SUBCATEGORIES[category].includes(subcategory));
}

// 이전 AI 예측과 저장된 초안을 제품 분류로 표시한다. 원본 예측은 보존한다.
export function productPrediction(category, subcategory) {
  if (category === 'accessory' && subcategory === 'hat') return { category: 'hat', subcategory: null };
  if (category === 'accessory' && subcategory === 'muffler') return { category, subcategory: 'scarf' };
  return { category, subcategory: subcategoryAllowed(category, subcategory) ? subcategory : null };
}
