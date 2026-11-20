#!/bin/sh
set -eu
if [ "$#" -ne 1 ]; then
  echo 'Usage: project.sh <new-directory>' >&2
  exit 2
fi
case $1 in
  /*) target=$1 ;;
  *) target=$PWD/$1 ;;
esac
mkdir -- "$target"
git -C "$target" init -q -b main
printf '# Driver fixture\n' >"$target/README.md"
git -C "$target" add -- README.md
git -C "$target" -c user.name='SymphonAI fixture' -c user.email=fixture@example.invalid -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -qm 'Initialize driver fixture'
printf 'Local changes for the test.\n' >>"$target/README.md"
printf '%s\n' "$target"
