/** Чистые функции моста, вынесенные для тестирования. */

export interface SpellCardLike {
	effects?: Array<{ kind?: string; formula?: string; damageType?: string; rollIndex?: number }>;
	target?: { count?: number };
}

export interface RollLike {
	record?: { total?: number; formula?: string; notation?: string };
}

/** Строка монет из снимка LSS: «1 зм, 25 см, 13 мм». */
export function formatLssCoins(coins: Record<string, number> | undefined | null): string | null {
	if (!coins || typeof coins !== "object") return null;
	const labels: Array<[string, string]> = [
		["pp", "пл"],
		["gp", "зм"],
		["ep", "эм"],
		["sp", "см"],
		["cp", "мм"],
	];
	const parts: string[] = [];
	for (const [key, label] of labels) {
		const n = Number((coins as Record<string, unknown>)[key]);
		if (Number.isFinite(n) && n !== 0) parts.push(`${Math.trunc(n)} ${label}`);
	}
	for (const [key, value] of Object.entries(coins)) {
		if (key === "total" || labels.some(([k]) => k === key)) continue;
		const n = Number(value);
		if (Number.isFinite(n) && n !== 0) parts.push(`${Math.trunc(n)} ${key}`);
	}
	return parts.length > 0 ? parts.join(", ") : "0 зм";
}

/** Число стрел Magic Missile: 3 на 1 уровне + 1 за уровень ячейки выше; учитывает target.count. */
export function magicMissileDartCount(spell: {
	name?: string;
	level?: number;
	castLevel?: number;
	card?: { target?: { count?: number } };
}): number | null {
	if (!/волшебн[а-я]*\s*стрел|magic\s*missile/i.test(String(spell.name ?? ""))) return null;
	const base = typeof spell.level === "number" ? spell.level : 1;
	const cast = typeof spell.castLevel === "number" ? spell.castLevel : base;
	const byLevel = Math.max(1, 3 + Math.max(0, cast - base));
	const targetCount = spell.card?.target?.count;
	return typeof targetCount === "number" && targetCount > 0
		? Math.max(byLevel, Math.trunc(targetCount))
		: byLevel;
}

export function targetCountFromCard(card: SpellCardLike | undefined): number {
	const count = card?.target?.count;
	return typeof count === "number" ? Math.max(1, Math.min(12, Math.trunc(count))) : 1;
}

export function damagePartsFromSpellCard(
	card: SpellCardLike | undefined,
	rolls: RollLike[],
): Array<{ total: number; formula: string; type: string }> {
	return (card?.effects ?? [])
		.filter((e) => e?.kind === "damage" && typeof e.rollIndex === "number")
		.map((e) => {
			const r = rolls[e.rollIndex as number];
			const rec = r?.record;
			const total = Number(rec?.total);
			if (!Number.isFinite(total)) return null;
			return { total, formula: rec?.formula ?? "", type: e.damageType ?? "" };
		})
		.filter((x): x is { total: number; formula: string; type: string } => !!x);
}

export function temporaryHpFromSpellCard(
	card: SpellCardLike | undefined,
	rolls: RollLike[],
): { total: number; formula: string } {
	let total = 0;
	let formula = "";
	for (const eff of card?.effects ?? []) {
		if (!(eff?.kind === "temporaryHp" || eff?.kind === "tempHp" || eff?.kind === "temporary_hp")) continue;
		const r = typeof eff.rollIndex === "number" ? rolls[eff.rollIndex] : undefined;
		const rec = r?.record;
		const value = Number(rec?.total);
		if (!Number.isFinite(value) || value <= 0) continue;
		total += value;
		const f = rec?.formula ?? rec?.notation ?? String(value);
		formula = formula ? `${formula} + ${f}` : f;
	}
	return { total, formula };
}

export interface ResourcePlan {
	current: number;
	max: number;
	action: "reset" | "adjust" | null;
	delta: number;
}

export function planResourceChange(input: {
	oldCurrent: number;
	oldMax: number | null;
	max: number;
	used: number;
}): ResourcePlan | null {
	const max = Math.trunc(input.max);
	const used = Math.trunc(input.used);
	if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(used)) return null;
	const current = Math.max(0, Math.min(max, max - used));
	if (input.oldCurrent === current && input.oldMax === max) return null;
	let action: "reset" | "adjust" | null = null;
	if (input.oldCurrent !== current) {
		action = current >= max && input.oldCurrent < max ? "reset" : "adjust";
	}
	return { current, max, action, delta: current - input.oldCurrent };
}

const ABILITY_KEYS = ["str", "dex", "con", "int", "wis", "cha"] as const;
const ABILITY_LABELS: Record<string, string> = {
	str: "Сила",
	dex: "Ловкость",
	con: "Телосложение",
	int: "Интеллект",
	wis: "Мудрость",
	cha: "Харизма",
};

function formatSigned(value: number): string {
	return value >= 0 ? `+${value}` : String(value);
}

export interface SheetSnapshotLike {
	ac?: number;
	attributes?: Record<string, { score?: number } | undefined>;
	saves?: Record<string, { modifier?: number; label?: string } | undefined>;
	skills?: Array<{ modifier?: number; label?: string; name?: string; id?: string; isProf?: boolean } | undefined>;
}

export function buildSheetFieldsFromSnapshot(snap: SheetSnapshotLike | undefined): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	if (!snap) return fields;
	if (typeof snap.ac === "number" && Number.isFinite(snap.ac)) fields.ac = Math.trunc(snap.ac);
	const scores: number[] = [];
	for (const key of ABILITY_KEYS) {
		const score = snap.attributes?.[key]?.score;
		if (typeof score !== "number" || !Number.isFinite(score)) {
			scores.length = 0;
			break;
		}
		scores.push(Math.trunc(score));
	}
	if (scores.length === ABILITY_KEYS.length) fields.stats = scores;
	if (snap.saves && typeof snap.saves === "object") {
		const parts = ABILITY_KEYS.map((key) => {
			const save = snap.saves?.[key];
			if (!save || typeof save.modifier !== "number" || !Number.isFinite(save.modifier)) return null;
			const label = save.label ?? ABILITY_LABELS[key] ?? key;
			return `${label} ${formatSigned(save.modifier)}`;
		}).filter((x): x is string => !!x);
		if (parts.length > 0) fields.save = parts.join(", ");
	}
	if (Array.isArray(snap.skills)) {
		const parts = snap.skills
			.map((skill) => {
				if (!skill || skill.isProf === false) return null;
				if (typeof skill.modifier !== "number" || !Number.isFinite(skill.modifier)) return null;
				const label = skill.label ?? skill.name ?? skill.id;
				if (!label) return null;
				return `${label} ${formatSigned(skill.modifier)}`;
			})
			.filter((x): x is string => !!x);
		if (parts.length > 0) fields.skillsaves = parts.join(", ");
	}
	return fields;
}
