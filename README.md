# LSS → Atlas Bridge

Obsidian-плагин-мост между **Long Story Short (Vortex)** и **Atlas VTT**. Мастер подключает один SSE-поток комнаты LSS и публикует её броски (`roll` / `spell.cast`) игрокам Atlas через `tableChat.post()`.

> **Версия 0.2.0.** Мост расширен интеграцией с **Atlas Combat Companion (RU)**: передаёт в CC атаки, урон, лечение и заклинания по области из LSS.

## Возможности

- Подключение к комнате LSS по SSE (OAuth PKCE или ручной токен).
- Публикация бросков игрокам Atlas (`roll`, `spell.cast`).
- Управление бросками Atlas: режимы **Оба / Только LSS / Только Atlas**.
- Интеграция с **Atlas Combat Companion** (`atlas-combat-companion`):
  - **атаки** LSS → выбор цели в Atlas, проверка КЗ, урон LSS;
  - **лечение** LSS → клик по цели, восстановление ОЗ (во всех режимах);
  - **AoE-заклинания** LSS («Огненный шар», «Конус холода») → рисование области на карте, спасброски и урон:
    - `bridgeSave: true` в режимах Оба/LSS (спас игроков вручную в LSS, NPC — автоматически из статблока);
    - `bridgeSave: false` в режиме Atlas (CC бросает спас и урон нативно);
  - **проверки/спасброски** LSS не трактуются как атаки.

## Изменения в 0.2.0 (список)

- **AoE-заклинания** из LSS:
  - `spellToAoe(name)` распознаёт «Огненный шар» (круг 20 футов, спас ЛОВ, 8d6 огнём) и «Конус холода» (конус 60 футов, спас ТЕЛ, 8d8 холодом).
  - В `onSpellCast` AoE передаётся в CC через `receiveFromBridge` с полями `aoe`, `shape`, `size`, `save`, `dc`, `damage`, `type`, `half`, `bridgeDmg`, `bridgeSave`.
  - `bridgeSave` учитывает режим: `true` для Оба/LSS, `false` для Atlas.
- **DC AoE**: `settings.aoeDc` (по нормализованному имени) с фолбэком `settings.aoeDcDefault` (по умолчанию 15).
- **Ручной спасбросок** игрока из LSS перехватывается в `onRoll` и передаётся в CC через `cc.applyAoESave({ attacker, total, dc })`.
- **Атаки**: нативная атака Atlas в режиме «Только Atlas» (`nativeAtlasAttack`), урон/лечение передаются отдельными вызовами.

## Сборка

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run build       # esbuild → main.js
```

Собранный `main.js` копируется в `.obsidian/plugins/lss-atlas-bridge/`.

## Лицензия

MIT
