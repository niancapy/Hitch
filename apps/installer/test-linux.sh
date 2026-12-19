#!/bin/sh
set -eu

work=$(mktemp -d)
root="$work/install here"
data="$work/user data"
cleanup() {
  if [ -s "$data/runtime/daemon.pid" ]; then run "$root/server/hitch-server" stop; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir "$work/cli" "$work/server"
tar -xzf dist/Hitch-CLI-linux-x64.tar.gz -C "$work/cli"
tar -xzf dist/Hitch-Server-linux-x64.tar.gz -C "$work/server"
test ! -e "$work/server/cli"
chmod +x "$work/server/server/node"
port=$("$work/server/server/node" -e '
  const listener = require("node:net").createServer().listen(0, "127.0.0.1", () => {
    console.log(listener.address().port)
    listener.close()
  })')
run() {
  env -i PATH="$PATH" HOME="$work" HITCH_PORT="$port" HITCH_DATA_DIR="$data" HITCH_MAIN_DRIVER=pi "$@"
}

run sh "$work/server/install.sh" --dir "$root"
test ! -e "$root/bin/hitch"
test -s "$data/runtime/daemon.pid"
cp "$data/runtime/daemon.pid" "$work/original.pid"
echo 'personal' > "$data/vault/user-note"
web="$root/server/apps/web/dist"
mv "$web" "$work/original-web"
mkdir "$web"
echo 'keep' > "$web/custom"
run sh "$work/cli/install.sh" --dir "$root"
cmp "$work/original.pid" "$data/runtime/daemon.pid"
cmp "$work/cli/server/apps/web/dist/index.html" "$web/index.html"
for asset in "$work/cli/server/apps/web/dist/assets/"*; do
  cmp "$asset" "$web/assets/${asset##*/}"
done
test "$(cat "$web/custom")" = 'keep'
test "$(run "$root/bin/hitch" tasks --json)" = '[]'

# Fail the CLI link after the server link was created, then retry with an existing server link.
mkdir "$work/mock"
cat > "$work/mock/ln" <<'EOF'
#!/bin/sh
for arg do
  case "$arg" in */bin/hitch) exit 71 ;; esac
done
command -p ln "$@"
EOF
chmod +x "$work/mock/ln"
echo 'previous' > "$root/cli/previous"
rm "$root/bin/hitch" "$root/bin/hitch-server" "$web/index.html"
for state in absent present; do
  if [ "$state" = present ]; then
    ln -s "$root/server/hitch-server" "$root/bin/hitch-server"
    echo 'existing web' > "$web/index.html"
  fi
  status=0
  run env PATH="$work/mock:$PATH" sh "$work/cli/install.sh" --dir "$root" || status=$?
  test "$status" = 71
  test "$(cat "$root/cli/previous")" = 'previous'
  test ! -L "$root/bin/hitch"
  if [ "$state" = present ]; then
    test "$(readlink "$root/bin/hitch-server")" = "$root/server/hitch-server"
    test "$(cat "$web/index.html")" = 'existing web'
  else
    test ! -L "$root/bin/hitch-server"
    test ! -e "$web/index.html"
  fi
  test "$(cat "$web/custom")" = 'keep'
  cmp "$work/original.pid" "$data/runtime/daemon.pid"
done
run sh "$work/cli/install.sh" --dir "$root"
test "$(cat "$web/index.html")" = 'existing web'
test "$(run "$root/bin/hitch" tasks --json)" = '[]'
run "$root/bin/hitch-server" stop

root="$work/clean CLI"
run sh "$work/cli/install.sh" --dir "$root"
test -s "$data/runtime/daemon.pid"
test "$(cat "$data/vault/user-note")" = 'personal'
run "$root/bin/hitch" doctor --json >/dev/null
echo 'Linux server and CLI installation checks passed'
