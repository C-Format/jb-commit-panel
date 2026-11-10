# JB Commit Panel

Вкладка **Git → Local Changes** в нижней панели VS Code, сделанная по образцу JetBrains:

- слева список изменений: группы Changes / Unversioned Files / Merge Conflicts, галочки, иконки из темы, цвета статусов, плоский вид или по папкам;
- под списком форма коммита: Amend, Commit, Commit and Push…;
- справа превью диффа выбранного файла: unified или side-by-side, свёртка неизменённых кусков, выделение слов, цвета JB.

Коммитятся ровно отмеченные файлы, как в JB. Индекс (staging) не участвует.

## Клавиши

| Где | Клавиша | Действие |
|---|---|---|
| список | ↑ ↓ ← → | навигация, свернуть/развернуть |
| список | Space | отметить или снять отметку |
| список | Enter / F4 / двойной клик | открыть файл |
| список | ⌥⌘Z | Rollback… |
| сообщение | ⌘⏎ | Commit |
| везде | ⌥⌘K | Commit and Push |
| везде | F7 / ⇧F7 | следующее или предыдущее изменение в диффе |

Правый клик по файлу открывает меню: Jump to Source, Show Diff in Editor, Rollback…, Copy Path, Reveal in Finder.

## Сборка

```bash
npm install
npm run package   # → jb-commit-panel.vsix
code --install-extension jb-commit-panel.vsix --force
```

Подробности по устройству и решениям описаны в `CLAUDE.md` в корне проекта.
