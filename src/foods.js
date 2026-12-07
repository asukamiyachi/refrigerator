// 食材カタログ（固定データ）
// - names: 画面に出す名前と、OCRで見つけたときに一致させる別名
// - labels: macOS Vision の画像分類ラベル（英語）との対応
// - image: public/img にあるイラスト（無い食材は汎用イラスト）
// - storage / days: 登録時の初期値（保存場所と、期限の目安日数）
const FOODS = [
  { key: 'milk', name: '牛乳', names: ['牛乳', 'ミルク', '成分無調整'], labels: ['milk'], image: 'food-milk.png', storage: 'fridge', expiryType: 'best', days: 7 },
  { key: 'egg', name: 'たまご', names: ['たまご', '卵', '玉子', 'タマゴ', '鶏卵'], labels: ['egg', 'eggs'], image: 'food-egg.png', storage: 'fridge', expiryType: 'best', days: 14 },
  { key: 'lettuce', name: 'レタス', names: ['レタス'], labels: ['lettuce', 'cabbage', 'leafy_green'], image: 'food-lettuce.png', storage: 'fridge', expiryType: 'consume', days: 5 },
  { key: 'tomato', name: 'トマト', names: ['トマト', 'ミニトマト', 'とまと'], labels: ['tomato'], image: 'food-tomato.png', storage: 'fridge', expiryType: 'consume', days: 7 },
  { key: 'chicken', name: '鶏むね肉', names: ['鶏むね肉', '鶏むね', '鶏肉', 'とり肉', 'チキン', '若鶏'], labels: ['chicken', 'poultry', 'meat'], image: 'food-chicken.png', storage: 'fridge', expiryType: 'consume', days: 2 },
  { key: 'ham', name: 'ハム', names: ['ハム', 'ロースハム'], labels: ['ham'], image: 'food-ham.png', storage: 'fridge', expiryType: 'best', days: 7 },
  { key: 'cheese', name: 'スライスチーズ', names: ['スライスチーズ', 'チーズ'], labels: ['cheese'], image: 'food-cheese.png', storage: 'fridge', expiryType: 'best', days: 30 },
  { key: 'bread', name: '食パン', names: ['食パン', 'パン'], labels: ['bread', 'toast'], image: 'food-bread.png', storage: 'pantry', expiryType: 'best', days: 4 },
  { key: 'yogurt', name: 'ヨーグルト', names: ['ヨーグルト'], labels: ['yogurt'], image: 'food-yogurt.png', storage: 'fridge', expiryType: 'best', days: 14 },
];

const GENERIC_IMAGE = 'food-generic.png';

/** 名前からカタログを探す（完全一致→部分一致） */
function findFood(name) {
  if (!name) return null;
  const n = String(name).trim();
  return (
    FOODS.find((f) => f.names.includes(n)) ||
    FOODS.find((f) => f.names.some((a) => n.includes(a))) ||
    null
  );
}

function imageFor(name) {
  const f = findFood(name);
  return f ? f.image : GENERIC_IMAGE;
}

module.exports = { FOODS, GENERIC_IMAGE, findFood, imageFor };
