import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundle = buildSync({
	entryPoints: [path.join(root, "src/helpers.ts")],
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const helpers = await import(
	"data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64")
);

test("formatLssCoins форматирует монеты и пропускает нулевые номиналы", () => {
	assert.equal(helpers.formatLssCoins({ gp: 1, sp: 25, cp: 13, total: 3.63 }), "1 зм, 25 см, 13 мм");
	assert.equal(helpers.formatLssCoins({ pp: 0, gp: 0, sp: 0, cp: 0 }), "0 зм");
	assert.equal(helpers.formatLssCoins(null), null);
	assert.equal(helpers.formatLssCoins(undefined), null);
});

test("magicMissileDartCount учитывает уровень и target.count", () => {
	assert.equal(helpers.magicMissileDartCount({ name: "Волшебная стрела", level: 1, castLevel: 1 }), 3);
	assert.equal(helpers.magicMissileDartCount({ name: "Волшебная стрела", level: 1, castLevel: 3 }), 5);
	assert.equal(
		helpers.magicMissileDartCount({ name: "Magic Missile", level: 1, castLevel: 1, card: { target: { count: 6 } } }),
		6,
	);
	assert.equal(helpers.magicMissileDartCount({ name: "Огненный шар", level: 3 }), null);
});

test("targetCountFromCard ограничивает количество целей", () => {
	assert.equal(helpers.targetCountFromCard(undefined), 1);
	assert.equal(helpers.targetCountFromCard({ target: { count: 5 } }), 5);
	assert.equal(helpers.targetCountFromCard({ target: { count: 99 } }), 12);
});

test("damagePartsFromSpellCard извлекает части урона с типами", () => {
	const parts = helpers.damagePartsFromSpellCard(
		{
			effects: [
				{ kind: "damage", damageType: "fire", rollIndex: 1 },
				{ kind: "temporaryHp", rollIndex: 2 },
				{ kind: "damage", damageType: "radiant", rollIndex: 3 },
				{ kind: "damage", damageType: "cold", rollIndex: 9 },
			],
		},
		[
			{ record: { total: 0, formula: "1d20" } },
			{ record: { total: 12, formula: "2d6" } },
			{ record: { total: 5, formula: "1d10" } },
			{ record: { total: 7, formula: "1d8" } },
		],
	);
	assert.deepEqual(parts, [
		{ total: 12, formula: "2d6", type: "fire" },
		{ total: 7, formula: "1d8", type: "radiant" },
	]);
});

test("temporaryHpFromSpellCard суммирует временные HP", () => {
	const res = helpers.temporaryHpFromSpellCard(
		{
			effects: [
				{ kind: "temporaryHp", rollIndex: 0 },
				{ kind: "tempHp", rollIndex: 1 },
				{ kind: "damage", rollIndex: 2 },
			],
		},
		[
			{ record: { total: 8, formula: "1d10" } },
			{ record: { total: 3, formula: "1d4" } },
			{ record: { total: 10, formula: "2d6" } },
		],
	);
	assert.deepEqual(res, { total: 11, formula: "1d10 + 1d4" });
});

test("planResourceChange планирует adjust и reset", () => {
	assert.deepEqual(
		helpers.planResourceChange({ oldCurrent: 1, oldMax: 3, max: 3, used: 1 }),
		{ current: 2, max: 3, action: "adjust", delta: 1 },
	);
	assert.deepEqual(
		helpers.planResourceChange({ oldCurrent: 1, oldMax: 3, max: 3, used: 0 }),
		{ current: 3, max: 3, action: "reset", delta: 2 },
	);
	assert.equal(helpers.planResourceChange({ oldCurrent: 2, oldMax: 3, max: 3, used: 1 }), null);
	assert.equal(helpers.planResourceChange({ oldCurrent: 2, oldMax: 3, max: 0, used: 1 }), null);
});

test("buildSheetFieldsFromSnapshot собирает ac, stats, save и skillsaves", () => {
	const fields = helpers.buildSheetFieldsFromSnapshot({
		ac: 16,
		attributes: {
			str: { score: 16 }, dex: { score: 14 }, con: { score: 15 },
			int: { score: 10 }, wis: { score: 13 }, cha: { score: 12 },
		},
		saves: {
			str: { modifier: 5 }, dex: { modifier: 2 }, con: { modifier: 4 },
			int: { modifier: 0 }, wis: { modifier: 1 }, cha: { modifier: 1 },
		},
		skills: [
			{ label: "Атлетика", modifier: 5, isProf: true },
			{ label: "Магия", modifier: 0, isProf: false },
			{ label: "Восприятие", modifier: 3, isProf: true },
		],
	});
	assert.equal(fields.ac, 16);
	assert.deepEqual(fields.stats, [16, 14, 15, 10, 13, 12]);
	assert.equal(fields.save, "Сила +5, Ловкость +2, Телосложение +4, Интеллект +0, Мудрость +1, Харизма +1");
	assert.equal(fields.skillsaves, "Атлетика +5, Восприятие +3");
});

test("неполные характеристики не попадают в stats", () => {
	const fields = helpers.buildSheetFieldsFromSnapshot({ attributes: { str: { score: 16 } }, ac: 15 });
	assert.equal(fields.ac, 15);
	assert.equal(fields.stats, undefined);
});

// Проверка CC-ru, если репозиторий лежит рядом (локальная разработка).
const ccPath = path.resolve(root, "..", "..", "atlas-combat-companion", "main.js");
if (existsSync(ccPath)) {
	const localRequire = createRequire(ccPath);
	const obsidianMock = {
		Plugin: class {},
		Notice: class {},
		ItemView: class {},
		Modal: class {},
		PluginSettingTab: class {},
		Setting: class {},
		TFile: class {},
		moment: { locale: () => "en" },
	};
	const mod = { exports: {} };
	const code = readFileSync(ccPath, "utf8");
	new Function("require", "module", "exports", "__dirname", "__filename", code)(
		(name) => (name === "obsidian" ? obsidianMock : localRequire(name)),
		mod,
		mod.exports,
		path.dirname(ccPath),
		ccPath,
	);
	const cc = mod.exports;
	const { applyDamageParts, damageMultiplier, setLang } = cc.__test;
	setLang("ru");
	test("CC-ru: типы урона по частям учитывают сопротивления, уязвимости и иммунитет", () => {
		const fm = { damage_resistances: "огонь", damage_vulnerabilities: "холод", damage_immunities: "яд" };
		assert.equal(damageMultiplier(fm, "fire").mult, 0.5);
		assert.equal(damageMultiplier(fm, "cold").mult, 2);
		assert.equal(damageMultiplier(fm, "poison").mult, 0);
		const res = applyDamageParts(fm, [
			{ total: 10, formula: "2d6", type: "огонь" },
			{ total: 7, formula: "1d8", type: "холод" },
			{ total: 5, formula: "1d6", type: "яд" },
		]);
		assert.equal(res.total, 5 + 14 + 0);
		assert.match(res.detail, /сопротивление огонь/);
	});
}
