#!/bin/sh
# Use the frontend's viem without a separate install (the build container has
# no registry access). On a normal machine `npm install` in agents/ works too.
set -e
cd "$(dirname "$0")"
if [ -d node_modules/viem ]; then echo "viem already available"; exit 0; fi
if [ -e ../frontend/node_modules/viem ]; then
  mkdir -p node_modules
  ln -sfn ../../frontend/node_modules/viem node_modules/viem
  echo "linked node_modules/viem -> frontend/node_modules/viem"
else
  npm install
fi
