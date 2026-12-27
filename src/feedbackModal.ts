import { App, Modal, Notice, Platform, PluginManifest, Setting, apiVersion } from "obsidian";
import {
	buildFeedbackIssueUrl,
	formatFeedbackForClipboard,
	type FeedbackReport,
	type FeedbackType,
} from "./feedback";

function getAtlasVersion(app: App): string | null {
	try {
		const registry = (app as unknown as {
			plugins?: {
				plugins?: Record<string, { manifest?: { version?: string }; api?: { atlasVersion?: string } }>;
				manifests?: Record<string, { version?: string }>;
			};
		}).plugins;
		const plugin = registry?.plugins?.["atlas-vtt"];
		const apiVersion = plugin?.api?.atlasVersion;
		if (typeof apiVersion === "string" && apiVersion.trim()) return apiVersion.trim();
		const version = plugin?.manifest?.version;
		if (typeof version === "string" && version.trim()) return version.trim();
		const manifestVersion = registry?.manifests?.["atlas-vtt"]?.version;
		if (typeof manifestVersion === "string" && manifestVersion.trim()) return manifestVersion.trim();
	} catch {
		/* ignore */
	}
	return null;
}

function environmentText(manifest: PluginManifest, atlasVersion: string | null): string {
	let os = "Unknown OS";
	if (Platform.isWin) os = "Windows";
	else if (Platform.isMacOS) os = "macOS";
	else if (Platform.isLinux) os = "Linux";
	const proc = (globalThis as { process?: { arch?: string; versions?: { electron?: string } } }).process;
	const obsidian = proc?.versions?.electron
		? `${apiVersion} (Electron ${proc.versions.electron})`
		: apiVersion;
	const system = proc?.arch ? `${os} ${proc.arch}` : os;
	const language = typeof navigator === "undefined" ? "unknown" : navigator.language;
	return [
		`- ${manifest.name}: ${manifest.version}`,
		`- Obsidian: ${obsidian}`,
		`- System: ${system}, language ${language}`,
		`- Atlas VTT: ${atlasVersion ?? "не обнаружен"}`,
	].join("\n");
}

/** Форма обратной связи: открывает новое GitHub-обращение с уже заполненными полями. */
export class FeedbackModal extends Modal {
	private type: FeedbackType = "bug";
	private title = "";
	private description = "";
	private steps = "";
	private includeEnvironment = true;
	private descriptionSetting?: Setting;
	private stepsSetting?: Setting;
	private environmentSummary?: HTMLElement;
	private environmentPre?: HTMLElement;
	private readonly environment: string;

	constructor(app: App, manifest: PluginManifest) {
		super(app);
		this.environment = environmentText(manifest, getAtlasVersion(app));
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle("Обратная связь");
		contentEl.addClass("lss-feedback-modal");
		contentEl.createEl("p", {
			cls: "lss-feedback-intro",
			text: "Опишите ошибку или предложите улучшение. После нажатия «Открыть на GitHub» откроется страница нового обращения в репозитории плагина с заполненными полями — проверьте текст и нажмите «Create issue».",
		});

		new Setting(contentEl)
			.setName("Тип обращения")
			.setClass("lss-feedback-field")
			.addDropdown((dropdown) =>
				dropdown
					.addOptions({
						bug: "Ошибка или недоработка",
						feature: "Запрос на улучшение",
					})
					.setValue(this.type)
					.onChange((value) => {
						this.type = value === "feature" ? "feature" : "bug";
						this.applyWording();
					}),
			);

		const titleSetting = new Setting(contentEl)
			.setName("Заголовок")
			.setDesc("Коротко о сути — это будет заголовком обращения на GitHub.")
			.setClass("lss-feedback-field");
		const input = titleSetting.controlEl.createEl("input", {
			cls: "lss-feedback-input",
			type: "text",
			attr: {
				maxlength: "120",
				placeholder: "Например: не применяется урон по цели",
			},
		});
		input.addEventListener("input", () => {
			this.title = input.value;
		});

		this.descriptionSetting = this.createTextarea(
			"Что произошло?",
			"Что вы сделали, чего ожидали и что произошло вместо этого?",
			6,
			(value) => {
				this.description = value;
			},
		);
		this.stepsSetting = this.createTextarea(
			"Шаги воспроизведения",
			"Необязательно. Нумерованные шаги помогают быстрее найти причину.",
			5,
			(value) => {
				this.steps = value;
			},
		);

		new Setting(contentEl)
			.setName("Приложить сведения об окружении")
			.setDesc(
				"Желательно: по версиям плагина, Obsidian и Atlas VTT проще воспроизвести проблему. Можно отключить — тогда сведения не попадут в обращение.",
			)
			.addToggle((toggle) =>
				toggle.setValue(this.includeEnvironment).onChange((value) => {
					this.includeEnvironment = value;
					this.updateEnvironmentPreview();
				}),
			);

		const details = contentEl.createEl("details", { cls: "lss-feedback-environment" });
		this.environmentSummary = details.createEl("summary");
		this.environmentPre = details.createEl("pre", { text: this.environment });
		this.updateEnvironmentPreview();

		const actions = contentEl.createDiv({ cls: "lss-feedback-actions" });
		const copyButton = actions.createEl("button", { text: "Скопировать отчёт" });
		copyButton.addEventListener("click", () => {
			void this.copyReport();
		});
		const openButton = actions.createEl("button", {
			text: "Открыть на GitHub",
			cls: "mod-cta",
		});
		openButton.addEventListener("click", () => this.openIssue());
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private createTextarea(
		name: string,
		desc: string,
		rows: number,
		onInput: (value: string) => void,
	): Setting {
		const setting = new Setting(this.contentEl)
			.setName(name)
			.setDesc(desc)
			.setClass("lss-feedback-field");
		const textarea = setting.controlEl.createEl("textarea", {
			cls: "lss-feedback-input",
			attr: { rows: String(rows) },
		});
		textarea.addEventListener("input", () => onInput(textarea.value));
		return setting;
	}

	private updateEnvironmentPreview(): void {
		if (this.environmentSummary) {
			this.environmentSummary.setText(
				this.includeEnvironment
					? "Сведения об окружении (будут приложены)"
					: "Сведения об окружении (не будут приложены)",
			);
		}
		if (this.environmentPre) this.environmentPre.hidden = !this.includeEnvironment;
	}

	private applyWording(): void {
		const bug = this.type === "bug";
		this.descriptionSetting
			?.setName(bug ? "Что произошло?" : "Что хотелось бы улучшить?")
			.setDesc(
				bug
					? "Что вы сделали, чего ожидали и что произошло вместо этого?"
					: "Опишите задачу или неудобство, которое решит улучшение.",
			);
		this.stepsSetting
			?.setName(bug ? "Шаги воспроизведения" : "Как это могло бы работать?")
			.setDesc(
				bug
					? "Необязательно. Нумерованные шаги помогают быстрее найти причину."
					: "Необязательно. Опишите желаемое поведение или интерфейс.",
			);
	}

	private validate(): FeedbackReport | null {
		if (!this.title.trim() || !this.description.trim()) {
			new Notice("Сначала добавьте заголовок и описание.");
			return null;
		}
		return {
			type: this.type,
			title: this.title,
			description: this.description,
			steps: this.steps,
			environment: this.includeEnvironment ? this.environment : "",
		};
	}

	private async copyReport(): Promise<void> {
		const report = this.validate();
		if (!report) return;
		try {
			await navigator.clipboard.writeText(formatFeedbackForClipboard(report));
			new Notice("Отчёт скопирован — вставьте его в обращение на GitHub.");
		} catch {
			new Notice("Не удалось скопировать отчёт в буфер обмена.");
		}
	}

	private openIssue(): void {
		const report = this.validate();
		if (!report) return;
		window.open(buildFeedbackIssueUrl(report), "_blank");
		new Notice("Открыл GitHub: проверьте текст и нажмите «Create issue».");
		this.close();
	}
}
