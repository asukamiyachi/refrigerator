// おすすめレシピ（固定データ）
// 在庫の食材と「使う食材」を照らし合わせて、期限が近い食材を多く使えるものから並べます。
const RECIPES = [
  { id: 'omelette', name: 'ふわとろオムレツ', minutes: 10, image: 'recipe-omelette.png', ingredients: ['たまご', 'ハム'], comment: 'たまごをおいしく使い切り！', monster: 'mon-red.png' },
  { id: 'salad', name: 'ハムとレタスのサラダ', minutes: 5, image: 'recipe-salad.png', ingredients: ['ハム', 'レタス', 'トマト'], comment: 'さっと作れてさっぱり！', monster: 'mon-yellow.png' },
  { id: 'friedrice', name: 'たまごハム炒飯', minutes: 15, image: 'recipe-friedrice.png', ingredients: ['たまご', 'ハム'], comment: '余った食材でボリューム満点！', monster: 'mon-purple.png' },
];

/** items: 在庫（toItem 済み）。各レシピに在庫との対応を付ける */
function recommend(items) {
  const urgentRank = { expired: 0, today: 1, tomorrow: 2, soon: 3, ok: 4 };
  return RECIPES.map((r) => {
    const ingredients = r.ingredients.map((name) => {
      const matches = items.filter((i) => i.name.includes(name) || (name === 'たまご' && /卵|玉子/.test(i.name)));
      matches.sort((a, b) => a.daysLeft - b.daysLeft);
      const m = matches[0];
      return { name, inStock: !!m, itemId: m?.id ?? null, urgency: m?.urgency ?? null, expiryDate: m?.expiryDate ?? null };
    });
    const have = ingredients.filter((i) => i.inStock).length;
    const urgentUse = ingredients.filter((i) => i.inStock && urgentRank[i.urgency] <= 2).length;
    return { ...r, ingredients, have, urgentUse };
  }).sort((a, b) => b.urgentUse - a.urgentUse || b.have - a.have);
}

module.exports = { RECIPES, recommend };
