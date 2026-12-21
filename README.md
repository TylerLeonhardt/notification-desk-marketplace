# Notification desk marketplace

A Copilot plugin marketplace with one plugin, [notification-desk](plugins/notification-desk/): a canvas and skill for working through your GitHub notifications.

## Install

**VS Code:** run **Chat: Install Plugin from Source**, enter `TylerLeonhardt/notification-desk-marketplace`, and pick **notification-desk**.

**Copilot CLI:**

```bash
copilot plugin marketplace add TylerLeonhardt/notification-desk-marketplace
copilot plugin install notification-desk@notification-desk-marketplace
```

Then see the [plugin README](plugins/notification-desk/README.md) to run your first triage.

## Development

```bash
node --test plugins/notification-desk/test/*.test.mjs
```

The tests need Node.js 22 or newer and `python3`. They use temporary directories and never call GitHub.

## License

[MIT](LICENSE)
