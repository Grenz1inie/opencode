# Action component acceptance fixture

The extension imports the original Salesforce Pronto `storefrontMenu.json` as its Widget body. The same catalog registers `tile/badge` once for the storefront menu and the separate dispatch inspection Widget.

- Source resource `@widget/c/storefrontMenu`. [Upstream composition](https://github.com/trailheadapps/pronto/blob/688614e240ce6f30740539ef0b438b4b724b0fba/src-base/main/default/uiWidgets/storefrontMenu/storefrontMenu.json)
- Pinned commit `688614e240ce6f30740539ef0b438b4b724b0fba`
- Git blob `97de2ce87f9b87f4ff1fbbbfd91a74bb40db325a`
- SHA-256 `63c1893b9bdd16bc5df046da6602f3aa91eae0de3dddbffcba7a6877226c1f83`
- Apache-2.0. [Pronto license](../../../../flight-action/src/resources/pronto/LICENSE.md)

Enable `experimental.action_ui` and load this directory through a `file:` entry in the project's `plugins`. The `show_registered_menu` and `show_registered_inspection` Actions expose distinct output types and bind each output through its own Renderer. On the menu, the existing button renderer binds the message content. A host interaction handler is required to send the message.

Use `Get-FileHash -Algorithm SHA256` on `pronto/storefrontMenu.json` before loading and after rendering. The scoped Git attribute preserves its upstream bytes across checkouts.
