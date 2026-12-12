// Settings section registry: adding a section = one `settings/<Xxx>Section.tsx` + one entry here
//
// The cross-section read/write channel, navigation and content container live in `Settings.tsx`
// (the shell); section files only render themselves. Array order = left nav order; `blurb` is used
// for both the nav item and the section header.
//
// `name` / `blurb` hold i18n keys (see web/src/i18n/catalogs/settings.ts): the shell translates them
// at render (`settings.<id>.name` / `settings.<id>.blurb`), so switching the language updates the
// navigation without a reload.
//
// **Sections are code-split** (0.1.9): each one is a `lazy()` chunk, so the launcher/wall first paint
// never downloads the settings screens — the five base sections plus plugin/app config add up to more
// JSX than the wall itself. Only the nav metadata stays eager (its labels come from i18n, not from the
// section module), and `Settings.tsx` owns the single Suspense fallback. Adding a section is still
// one file + one entry; the `lazy()` wrapper is the only extra line.

import { lazy } from 'react'
import type { SettingsSection } from './shared'

const GeneralSection = lazy(() => import('./GeneralSection'))
const HotkeySection = lazy(() => import('./HotkeySection'))
const CapsulesSection = lazy(() => import('./CapsulesSection'))
const PluginsSection = lazy(() => import('./PluginsSection'))
const TraySection = lazy(() => import('./TraySection'))

export const BASE_SETTINGS_SECTIONS: SettingsSection[] = [
  {
    id: 'general',
    name: 'settings.general.name',
    icon: 'settings',
    group: 'core',
    blurb: 'settings.general.blurb',
    render: (props) => <GeneralSection {...props} />,
  },
  {
    id: 'hotkeys',
    name: 'settings.hotkeys.name',
    icon: 'keyboard',
    group: 'core',
    blurb: 'settings.hotkeys.blurb',
    render: (props) => <HotkeySection {...props} />,
  },
  {
    id: 'tray',
    name: 'settings.tray.name',
    icon: 'tray',
    group: 'core',
    blurb: 'settings.tray.blurb',
    render: (props) => <TraySection {...props} />,
  },
  {
    id: 'capsules',
    name: 'settings.capsules.name',
    icon: 'capsule',
    group: 'extension',
    blurb: 'settings.capsules.blurb',
    render: (props) => <CapsulesSection {...props} />,
  },
  {
    id: 'plugins',
    name: 'settings.plugins.name',
    icon: 'plugin',
    group: 'extension',
    blurb: 'settings.plugins.blurb',
    render: (props) => <PluginsSection {...props} />,
  },
]

export const SETTINGS_SECTIONS = BASE_SETTINGS_SECTIONS
