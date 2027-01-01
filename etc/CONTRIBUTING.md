# Sign the DCO

You need to "sign off" your commits with `git commit -s` to indicate that you agree to the [Developer Certificate of Origin](https://developercertificate.org/), also reproduced in-tree [here](DCO.txt).

LLM-assisted contributions are welcome. The sign-off still is yours: review and test the
change, and only sign it if you can certify the DCO for all of it. Code adapted from another
project, such as Helix, needs a comment that names its source and license.

# Basic setup

With Node.js and `npm` installed:

```bash
# Install dependencies
npm i

# Run the demo playground (with livereloading)
npm run demo

# Build the package
npm run build

# Run the test suite
# (you need to run a build before)
npm test

# Format the source code
npx prettier . --write

```
