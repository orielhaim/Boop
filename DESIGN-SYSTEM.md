# Boop design system

Use semantic tokens from `src/theme/tokens.ts` for light and dark palettes, surfaces, typography, spacing, and motion. Use Unistyles callbacks for theme-dependent styles and the styles returned by `useVariants()` for discrete states. Use `useTheme()` for React and native props. Keep animated transforms and offsets in Reanimated. Safe Area Context and Keyboard Controller own insets.

Use `Ink` for text, the Phosphor `Icon` registry for actions, `CategoryIcon` for settings, and grouped lists for related rows. Import individual glyphs. Use logical directions and translated English and Hebrew copy. Use `CountBadge` for notification counts and put the full accessible count on its parent control.

## Glass and theme changes

Keep an optical glass layer separate from the GlassyUI backdrop it samples. Place the backdrop behind the renderer in the same window and scope it to the focused route. Use the opaque material when Reduce Transparency is enabled or sampling is unavailable or prohibited. Keep the older blur target for scrim and media layers that intentionally use blur alone. The theme switcher captures the outgoing frame before committing the new palette. Preserve capture authorization and release the snapshot after the transition.

Use verified local avatar bytes or the stable identity gradient. Rendering an avatar does not authorize fetching it.

## Dock interactions

A tap moves the active capsule and transitions the artwork of the departing and arriving tabs. Keep the contact shadow at rest. Keep any intermediate glyphs and labels stationary, unselected, and free of lens distortion, even on a reversal. Only an active pan lifts the lens, lights the glass and refracts the artwork. Preserve its momentum and return the material to rest on release or cancellation.

When Social or the account section expands, narrow the primary strip and bring its slot centers together while keeping its height and glyph sizes. Scrolling leaves the dock seated at its usual bottom inset.

## Anchored menus

Use `ActionMenu` for data-driven choices and `GlassDropdown` from `src/components/glassyui/glass-dropdown.tsx` for custom controls, subtitles, separators, nested actions, and controlled menus. Each native window needs one `DialogBoundary`. Use `DialogModal` for a second window. The host revokes active menus when account access ends or a dialog takes priority.

```tsx
<GlassDropdown>
  <GlassDropdown.Trigger accessibilityLabel={t("options")}>
    <GlassButton>
      <Icon name="more" />
    </GlassButton>
  </GlassDropdown.Trigger>
  <GlassDropdown.Content alignment="end">
    <GlassDropdown.Item icon="edit" onSelect={edit}>
      {t("edit")}
    </GlassDropdown.Item>
    <GlassDropdown.Separator />
    <GlassDropdown.Item icon="trash" destructive onSelect={confirmDelete}>
      {t("delete")}
    </GlassDropdown.Item>
  </GlassDropdown.Content>
</GlassDropdown>
```

Keep adjacent triggers visible. Wrap only the relevant control inside a shared toolbar. If a whole row responds to a tap, pass a ref to its visible value and chevron as `anchorRef` on `ActionMenu` or `GlassDropdown.Trigger`. Give the measured view `collapsable={false}`. The row stays in place and the menu aligns to the accessory. Use `placement="overlap"` only when a standalone button should become the menu. Use `activation="manual"` when an existing component owns its tap and long press, as in the chat composer.

Native rows determine the width, including icon and state columns. The default range is 156–328 points, capped by the safe width. Set `minWidth` and `maxWidth` on `Content` for a specific control. Long labels and subtitles wrap. Tall menus scroll within the available space. Avoid fixed row heights. Use `keepOpen` for repeated toggles, `checked` for independent choices, and `selected` for the active choice. Pass `open` and `onOpenChange` for controlled state, or hold a `GlassDropdownHandle` to call `open()`, `close()`, and `toggle()`.

In the Design Lab, use Glass menus to exercise a shared toolbar, an overlapping button, a bottom shortcut list, a long label, and an interrupted close. Repeat with both palettes, Hebrew, reduced motion, and reduced transparency. A tap outside dismisses the menu without activating the underlying control, including another trigger. A second tap during absorption can open a menu immediately.

## Dialogs and switches

Use `useDialog()` for application dialogs. `show()` resolves to an action index or `undefined` on dismissal. Give destructive actions the danger tone and an explicit cancel action. Use `onSelect` for navigation and OS handoffs. Use `run(signal)` for work that must keep the dialog open and disable input while pending. Recheck authorization before committing operations that cannot be canceled. Keep system permission and authentication prompts native.

Place dialog callers under the current window's boundary. Use `DialogModal` for native windows and `useWindowDialog()` for handoffs that replace the source route. Screen-scoped dialogs retire on blur or unmount. App Lock and account retirement clear requests across windows.

Use `PreferenceToggle` in grouped settings and the controlled `Switch` elsewhere. Label standalone switches and disable changes while an operation that cannot run concurrently is pending.

## Editors and pickers

Use `GlassSheet` for a short, single-step editor and `GlassTray` for related steps with their own Back navigation. A tray owns the keyboard inset and the exit animation. Use `Screen keyboardAware` for longer forms. Keep the submit action reachable when the keyboard is open and show validation near the field that needs attention.

Open the new chat, new call, contact, and public QR flows through `useIdentitySheet`. Keep identity-key import and export in their protected window. Use the same `QrViewfinder` for camera lifecycle and framing. Only the caller decides which QR payloads are valid.

Keep the appearance preview and chat on the same conversation palette and backdrop. Settings search uses the localized category list and nested destinations in `src/components/settings/directory.ts`. Mirror each route's feature guard when adding a shortcut.

## Verify UI changes

Open **Settings → Appearance → Design lab** in a development build. Exercise both themes, RTL, font scaling, Reduce Motion, Reduce Transparency, and App Lock where relevant. Verify native transitions in a release build. See [AGENTS.md](AGENTS.md) for platform validation limits.
