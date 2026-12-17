#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
rm -f /run/lb-ready
exec 9>/data/.runtime.lock
flock -n 9 || { echo 'Volume already in use'; exit 1; }
export DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1
bash dependencies.sh >/var/log/ladybird-dependencies.log 2>&1 || { tail -10 /var/log/ladybird-dependencies.log;exit 1; }
assets=/opt/assets
mkdir -p "$assets"
release=https://github.com/MauricioPerera/ladybird-agentic/releases/download/hostinger-native-2e336a5-verified.1
asset(){
  local target=$assets/$1
  if [[ ! -f $target ]]; then
    curl --proto '=https' --proto-redir '=https' -fLsS --retry 4 --connect-timeout 20 --max-time 900 "$2" -o "$target.part"
    echo "$3  $target.part"|sha256sum -c -
    mv "$target.part" "$target"
  fi
  echo "$3  $target"|sha256sum -c -
}
asset browser.tgz "$release/native.tar.gz" 0beec327710e56dc19fd7948f33a1bc0adcbd70f637eedad1420172dd2b3469e
asset whisper-cli "$release/whisper-cli" 4ceca8c9eaad711ff68841da5c2fb58bc16d75b1d4f67e686deedb698e9e21aa
asset ggml-base.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin 60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe
python3 -I -B prepare.py
bash state.sh
bash tls.sh
umask 077
exec python3 -I -B -u serve.py
