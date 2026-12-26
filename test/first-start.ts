/** Prints the first start of a rented Ubuntu machine, for a real one to run. See .github/workflows/ci.yml. */
import { firstStart } from "../src/clouds.ts";

console.log(
  firstStart(
    `set -eu
for _ in $(seq 120); do
  if docker info > /dev/null 2>&1; then break; fi
  sleep 1
done
docker run --rm hello-world > /dev/null
docker buildx version > /dev/null
echo "$(id -un) $HOME" > "$HOME/result"
`,
    7200,
  ),
);
