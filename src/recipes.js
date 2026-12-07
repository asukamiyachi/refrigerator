// おすすめレシピ（固定データ）
// 在庫の食材と「使う食材」を照らし合わせて、期限が近い食材を多く使えるものから並べます。
const RECIPES = [
  { id: 'omelette', name: 'ふわとろオムレツ', minutes: 10, serves: 1, image: 'recipe-omelette.png', ingredients: ['たまご', 'ハム'], comment: 'たまごをおいしく使い切り！', monster: 'mon-red.png',
    amounts: { たまご: '2個', ハム: '2枚' }, extras: ['牛乳 大さじ1', 'バター 10g', '塩こしょう 少々', 'ケチャップ 適量'],
    steps: ['ハムを1cm角に切る。', 'ボウルにたまご・牛乳・塩こしょうを入れて、よく混ぜる。', 'フライパンにバターを中火で溶かし、卵液を流し入れる。', '大きくかき混ぜて半熟になったらハムをのせ、端から包むように形を整える。', 'お皿に移して、ケチャップをかけたら完成。'] },
  { id: 'salad', name: 'ハムとレタスのサラダ', minutes: 5, serves: 2, image: 'recipe-salad.png', ingredients: ['ハム', 'レタス', 'トマト'], comment: 'さっと作れてさっぱり！', monster: 'mon-yellow.png',
    amounts: { ハム: '3枚', レタス: '1/4玉', トマト: '1個' }, extras: ['オリーブオイル 大さじ1', '酢 小さじ2', '塩こしょう 少々'],
    steps: ['レタスは洗って水気をよく切り、食べやすくちぎる。', 'トマトはくし切り、ハムは短冊切りにする。', 'オリーブオイル・酢・塩こしょうを混ぜてドレッシングを作る。', '野菜とハムをお皿に盛り、食べる直前にドレッシングをかける。'] },
  { id: 'friedrice', name: 'たまごハム炒飯', minutes: 15, serves: 1, image: 'recipe-friedrice.png', ingredients: ['たまご', 'ハム'], comment: '余った食材でボリューム満点！', monster: 'mon-purple.png',
    amounts: { たまご: '1個', ハム: '2枚' }, extras: ['ごはん 200g', '長ねぎ 5cm', 'ごま油 大さじ1', '鶏がらスープの素 小さじ1/2', 'しょうゆ 小さじ1'],
    steps: ['ハムと長ねぎを細かく刻む。', 'フライパンにごま油を強火で熱し、溶いたたまごを入れてすぐごはんを加える。', 'ごはんをほぐしながら炒め、パラッとしてきたらハムとねぎを加える。', '鶏がらスープの素で味をつけ、最後に鍋肌からしょうゆを回し入れて完成。'] },
];

/** items: 在庫（toItem 済み）。各レシピに在庫との対応を付ける */
function recommend(items) {
  // 消費期限が過ぎた食材は食べない前提なので、レシピの材料にしない（賞味期限切れは「早めに」として扱う）
  items = items.filter((i) => !(i.expiryType === 'consume' && i.urgency === 'expired'));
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
