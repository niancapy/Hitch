#!/bin/sh
set -eu
umask 077

payload=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$#:${1-}" in
  0:) root="$HOME/.local/lib/hitch"; bin="$HOME/.local/bin" ;;
  2:--dir) root=${2:?Install directory required}; bin="$root/bin" ;;
  *) echo "Usage: sh install.sh [--dir PATH]" >&2; exit 2 ;;
esac
mkdir -p -- "$root" "$bin"
root=$(realpath -- "$root")
bin=$(realpath -- "$bin")
exec 9>"$root/.install.lock"
flock -w 45 9

for entry in server/hitch-server cli/hitch; do
  if [ ! -d "$payload/${entry%/*}" ]; then continue; fi
  command="$bin/${entry##*/}"
  if [ -L "$command" ] && [ "$(readlink "$command")" = "$root/$entry" ]; then continue; fi
  if [ -e "$command" ] || [ -L "$command" ]; then
    echo "Existing command at $command" >&2
    exit 1
  fi
done
if [ -d "$payload/cli" ] && [ -e "$root/cli" ] && [ ! -f "$root/cli/hitch" ]; then
  echo "Existing directory at $root/cli" >&2
  exit 1
fi

stage=$(mktemp -d "$root/.install-XXXXXXXX")
web="$root/server/apps/web/dist"
new_links=
installed_cli=false
repaired_web=false
cleanup() {
  if [ "$?" -ne 0 ]; then
    if "$installed_cli"; then mv -T "$root/cli" "$stage/cli"; fi
    if [ -d "$stage/previous" ]; then mv -T "$stage/previous" "$root/cli"; fi
    for name in $new_links; do rm -f -- "$bin/$name"; done
    if "$repaired_web"; then mv -T "$web" "$stage/web"; fi
    if [ -d "$stage/previous-web" ]; then mv -T "$stage/previous-web" "$web"; fi
  fi
  rm -rf -- "$stage"
}
trap cleanup EXIT

link_command() {
  name=${1##*/}
  # The preflight already checked the target of any existing link.
  if [ ! -L "$bin/$name" ]; then
    ln -sT "$root/$1" "$bin/$name"
    new_links="$new_links $name"
  fi
}

if [ -d "$payload/cli" ]; then
  cp -R "$payload/cli" "$stage/cli"
  chmod 700 "$stage/cli/hitch"
fi
if [ -d "$root/server" ]; then
  if [ ! -x "$root/server/node" ] || [ ! -x "$root/server/hitch-server" ] || [ ! -f "$root/server/service.js" ] || [ ! -f "$root/server/packages/daemon/dist/cli.js" ]; then
    echo "Incomplete Hitch service in $root/server" >&2
    exit 1
  fi
  if [ ! -s "$web/index.html" ]; then
    if [ ! -s "$payload/server/apps/web/dist/index.html" ]; then
      echo "Missing Web entry in installation package" >&2
      exit 1
    fi
    mkdir -p "$root/server/apps/web" "$stage/web"
    if [ -d "$web" ]; then cp -R "$web/." "$stage/web/"; fi
    cp -R --remove-destination "$payload/server/apps/web/dist/." "$stage/web/"
    if [ -d "$web" ]; then mv -T "$web" "$stage/previous-web"; fi
    mv -T "$stage/web" "$web"
    repaired_web=true
  fi
  "$root/server/hitch-server" ensure 9>&-
else
  cp -R "$payload/server" "$stage/server"
  chmod 700 "$stage/server/node" "$stage/server/hitch-server"
  mv "$stage/server" "$root/server"
  if ! "$root/server/hitch-server" ensure 9>&-; then
    mv "$root/server" "$stage/server"
    exit 1
  fi
fi
link_command server/hitch-server
if [ -d "$stage/cli" ]; then
  if [ -e "$root/cli" ]; then mv -T "$root/cli" "$stage/previous"; fi
  mv -T "$stage/cli" "$root/cli"
  installed_cli=true
  link_command cli/hitch
fi
echo "Hitch server: $bin/hitch-server"
if "$installed_cli"; then echo "Hitch CLI: $bin/hitch"; fi
