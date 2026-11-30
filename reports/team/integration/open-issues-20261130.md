# Проверка открытых проблем 2026-11-30

Общая production-сборка содержит runtime 3fd433a (backup) и 24927e2 (контраст). Тесты включают 7980a92, 8888457, bd41191, d100b61. Последующие коммиты меняли отчёты. Публикации нет.

- npm run check: 123 файла, 825 passed / 2 skipped; npm run lint: успешно.
- npm run build: успешно. Прицельный production e2e: 11 passed / 3 штатных Safari-only skipped, 0 failed, WebKit и Chromium, один воркер, без retries, 1,1 мин.
- Проверены повреждённые субтитры, замена GPU-холста, контраст, длительность выбора файла, single-flight backup, отмена/отказ и успешный повтор резервного копирования.
- Последний полный CI 46389065344 (1123/0/53) относится к 33ea135 до этих правок. Полный прогон нового кандидата не заявляется.

Воспроизведение: собрать npm run build, поднять vite preview на 4368, затем:

```sh
E2E_SLOTS=1 E2E_URL=http://localhost:4368/ sh scripts/e2e-slot.sh npx playwright test e2e/qa-ds.spec.ts e2e/qa-media-backup.spec.ts e2e/editor.spec.ts e2e/qa-ios-import.spec.ts --grep 'the gallery of tokens|a double tap packs|declining or refusing|the preview comes back after the GPU|the picker was open 20 s|backup with damaged parts inside its clips' --workers=1 --retries=0
```

Парные доказательства: [контраст](../quiet-button-contrast.md), [тесты времени и холста](../picker-preview-controls.md), [повреждённые субтитры](../../sw-d-11.md). Backup: 33ea135 даёт два чтения проекта при двойном клике и marker=1/success=1 после отмены; 4b60f86 даёт одно чтение, marker отсутствует/success=0 после AbortError и NotAllowedError, последующий ZIP целый. Проверка штатного окна iPhone для backup остаётся в L5.

Пять строк закрыты по доказательствам: SW-CI-1, SW-CI-2, SW-U-14, SW-B-3, SW-D-11. SW-U-13 и новая SW-A-23 имеют исправление, ждут L5. Автоматический Cutout существует, ручной кисти нет; SW-C-6 остаётся воспроизведённой. SW-B-2 и SW-E3-7 получили измерения, но недостаточно оснований для закрытия. npm audit: 4 moderate, 0 high/critical, SW-DEP-1 сохраняется.
