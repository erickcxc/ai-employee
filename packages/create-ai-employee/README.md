# create-ai-employee

Sets up [ai-employee](https://github.com/erickcxc/ai-employee), an open-source AI employee for a
service business: he answers calls in the browser, books visits and drafts texts, and no text reaches
a customer until the owner approves it.

```sh
npm create ai-employee my-employee
```

You get a working copy with a sample business and no keys to set. It needs [Bun](https://bun.sh) to run.

What the command does, in order:

1. Downloads one fixed commit of the project from GitHub, the one this version was tested with.
2. Writes `.env.local` with a new session secret and encryption key, made on your machine.
3. Runs `bun install` and loads the sample business.

It never writes into a folder that already has files, and it sends nothing about you anywhere.

MIT license.
