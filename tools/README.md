# Инструменты

`make-menu-images.mjs` рисует картинки разделов меню бота (`server/assets/menu/*.png`, чёрно-белый стиль, 1280x640).
Готовые картинки уже лежат в репозитории, перерисовывать нужно только при изменении дизайна.

```
npm i --prefix /tmp/fonts @fontsource/inter
FONT_DIR=/tmp/fonts/node_modules/@fontsource/inter/files node tools/make-menu-images.mjs
```
Нужен установленный Playwright с Chromium. Шрифт Inter распространяется по лицензии SIL OFL.
