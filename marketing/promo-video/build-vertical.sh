#!/bin/sh
# Genera ../promo-video-vertical (1080x1920) da questo progetto: stessa animazione, classe "v" per l'impaginazione.
cd "$(dirname "$0")" && V=../promo-video-vertical && mkdir -p $V && rm -rf $V/assets && cp -R assets $V/ \
  && cp hyperframes.json package.json .gitignore $V/ && sed 's/"promo-video"/"promo-video-vertical"/' meta.json > $V/meta.json \
  && sed -e 's/<html lang="en"/<html lang="en" class="v"/' \
  -e 's/width=1920, height=1080/width=1080, height=1920/' \
  -e 's/data-width="1920" data-height="1080"/data-width="1080" data-height="1920"/' index.html > $V/index.html
