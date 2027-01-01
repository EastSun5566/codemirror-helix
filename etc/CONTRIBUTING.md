# Sign the DCO

You need to "sign off" your commits with `git commit -s` to indicate that you agree to the [Developer Certificate of Origin](https://developercertificate.org/), also reproduced in-tree [here](DCO.txt).

LLM-assisted contributions are welcome. The sign-off still is yours: review and test the
change, and only sign it if you can certify the DCO for all of it. Code adapted from another
project, such as Helix, needs a comment that names its source and license.

# Basic setup

With the Node.js version in `.node-version` and [pnpm](https://pnpm.io) installed:

```bash
# Install dependencies
pnpm install

# Run the demo playground (with livereloading)
pnpm run demo

# Build the package
pnpm run build

# Run the test suite
# (you need to run a build before)
pnpm test

# Format the source code
pnpm run format

# Lint it
pnpm run lint
```
