# Design System: Parallel Drive UI/UX
### "The Elevated Companion"

---

## 1. Overview & Creative North Star

### Philosophy: "The Digital Co-Pilot"
This design system moves away from the static, boxy constraints of traditional utility apps toward a fluid, editorial experience. It is built on the philosophy of **Adaptive Sanctuary** — creating a digital environment that feels as secure and high-end as a luxury vehicle's cockpit, yet remains approachable and human.

To break the "template" look, this system utilizes **Intentional Asymmetry** and **Tonal Depth**. Instead of centering every element, we use generous white space and off-grid typography alignments to guide the eye. Overlapping elements and "floating" glass containers replace rigid partitions, creating a sense of movement and real-time connection essential for a driving companion.

### Project Metadata
| Property | Value |
|---|---|
| Stitch Project ID | `6098751496146156991` |
| Device Target | Mobile (390px wide) |
| Color Mode | Light |
| Design Variant | Fidelity |

---

## 2. Color System

### Brand Colors
| Role | Token | Hex |
|---|---|---|
| Primary | `primary` | `#00288E` |
| Primary Container | `primary_container` | `#1E40AF` |
| Secondary | `secondary` | `#0058BE` |
| Secondary Container | `secondary_container` | `#2170E4` |
| Tertiary | `tertiary` | `#003D27` |
| Tertiary Container | `tertiary_container` | `#00563A` |
| Error | `error` | `#BA1A1A` |

### Override Colors (Active Palette)
| Role | Hex |
|---|---|
| Primary Override | `#1E40AF` |
| Secondary Override | `#3B82F6` |
| Tertiary Override | `#10B981` |
| Neutral Override | `#0F172A` |

### Surface Hierarchy
Treat the UI as a series of physical layers — like stacked sheets of frosted glass.

| Layer | Token | Hex | Usage |
|---|---|---|---|
| Base | `background` | `#FAF8FF` | Page background |
| Secondary | `surface_container_low` | `#F2F3FF` | Secondary groupings |
| Elevated | `surface_container_highest` | `#DAE2FD` | Primary interactive cards |
| Floating | `surface_container_lowest` | `#FFFFFF` | Pop-up cards |
| Surface | `surface` | `#FAF8FF` | General surface |
| Surface Bright | `surface_bright` | `#FAF8FF` | Highlighted surfaces |
| Surface Container | `surface_container` | `#EAEDFF` | Standard containers |
| Surface Container High | `surface_container_high` | `#E2E7FF` | Raised containers |
| Surface Dim | `surface_dim` | `#D2D9F4` | Dimmed surfaces |
| Surface Variant | `surface_variant` | `#DAE2FD` | Variant surfaces |

### On-Color Tokens
| Token | Hex |
|---|---|
| `on_background` | `#131B2E` |
| `on_surface` | `#131B2E` |
| `on_surface_variant` | `#444653` |
| `on_primary` | `#FFFFFF` |
| `on_secondary` | `#FFFFFF` |
| `on_tertiary` | `#FFFFFF` |
| `on_error` | `#FFFFFF` |

### Outline Tokens
| Token | Hex | Usage |
|---|---|---|
| `outline` | `#757684` | Standard outlines |
| `outline_variant` | `#C4C5D5` | Subtle dividers (15% opacity only) |

### Inverse Tokens
| Token | Hex |
|---|---|
| `inverse_surface` | `#283044` |
| `inverse_on_surface` | `#EEF0FF` |
| `inverse_primary` | `#B8C4FF` |

---

## 3. The "No-Line" Rule

**Explicit Instruction:** Designers are prohibited from using 1px solid borders for sectioning. Structural boundaries must be defined solely through background color shifts or subtle tonal transitions.

- ✅ A `surface_container_low` card on a `surface` background provides all the definition needed.
- ✅ Use `outline_variant` at **15% opacity max** as a "Ghost Border" only when accessibility requires it.
- ❌ Never use 100% opaque borders.

---

## 4. The "Glass & Gradient" Rule

### Glassmorphism
Used for all floating dialogs and navigation overlays.
```
background: surface_variant (#DAE2FD) at 60% opacity
backdrop-filter: blur(20px)
```

### Signature Gradient (CTAs)
```
background: linear-gradient(135deg, #00288E, #0058BE)
```
Use for all primary call-to-action buttons to give them "soul" and visual weight.

---

## 5. Typography

### Font Strategy (Dual-Font)
| Role | Font | Rationale |
|---|---|---|
| Headlines & Display | **Manrope** | Geometric sans-serif; feels engineered and modern |
| Body, Titles & Labels | **Plus Jakarta Sans** | High x-height; excellent at-a-glance readability |

### Type Scale
| Style | Font | Size | Weight | Usage |
|---|---|---|---|---|
| Headline LG | Manrope | `2rem` | Bold | High-impact status updates |
| Title MD | Plus Jakarta Sans | `1.125rem` | Semibold | Card headers |
| Body LG | Plus Jakarta Sans | `1rem` | Regular | Primary information |
| Body SM | Plus Jakarta Sans | `0.875rem` | Regular | Micro-copy, driving-scenario labels |

### Typography Strategy
Use **extreme scale contrast**. Pairing a `display-md` headline with a `body-sm` label creates a sophisticated, editorial hierarchy that feels intentional and high-end.

Use **asymmetrical margins** for headlines (e.g., `24px left, 32px right`) to create an editorial feel.

---

## 6. Shape & Spacing

### Corner Radius
| Level | Value | Usage |
|---|---|---|
| Minimum | `0.75rem` (12px) | Smallest permissible radius; all elements |
| Standard | `1rem` (16px) | Cards and list items |
| Large (CTA) | `1.5rem` (24px) | Primary buttons |
| Round (Pill) | `999px` | Chips, badges |

> **Rule:** Never use sharp corners. Every element must use at least `0.75rem` corner radius to maintain the "Friendly" brand personality.

### Spacing Scale
- **Base unit:** `8px`
- **Scale multiplier:** `2`
- List item spacing: `12px` vertical whitespace between items (no dividers)

---

## 7. Elevation & Depth

### The Layering Principle
Depth is achieved through **Tonal Layering** rather than borders or lines. Always nest a "lighter" surface inside a "darker" surface (or vice versa) to create a natural, shadowless lift.

### Ambient Shadows
When a physical lift is required (e.g., Floating Action Button):
```
box-shadow: 0px 12px 32px rgba(19, 27, 46, 0.06)
```
The shadow must feel like ambient light — not a hard drop shadow.

### Floating State
Cards use `surface_container_lowest` (`#FFFFFF`) to "pop" against the `surface` background.

---

## 8. Components

### Buttons
| Type | Style |
|---|---|
| **Primary** | Gradient fill (primary → secondary), `1.5rem` radius, scale to `0.95` on press |
| **Secondary** | `surface_container_high` fill, `primary` text, no border |
| **Tertiary** | Ghost style — `primary` text, `surface_variant` bg on hover/tap |

### Cards & Lists
- `1rem` (16px) rounded corners
- No divider lines — separate items with `12px` vertical whitespace
- Use surface token shifts (`surface_container_low` → `surface_container_lowest`) for visual separation

### Input Fields
```
Style:       Soft neumorphic inset
Fill:        surface_container_low
Active:      2px "Ghost Border" — secondary at 30% opacity
```

### Signature Component: The Connection Pulse
For real-time driving companionship status:
- A `secondary` color circle with a 2-stop expanding ripple effect at 10% opacity
- Signifies active connection without cluttering the UI
- Animation: infinite radial pulse, 1.5s ease-in-out

### Navigation Bars
- Use backdrop blur to let map/content "bleed" through
- `surface_variant` at 60% opacity + 20px blur

---

## 9. Motion & Animation

### Easing Curve (Signature)
```
cubic-bezier(0.34, 1.56, 0.64, 1)
```
This "springy" easing creates a high-end feel and avoids robotic stiffness of linear animations. Apply to **all transitions**.

### Interaction States
| State | Effect |
|---|---|
| Press | Scale to `0.95` |
| Hover | Subtle `surface_variant` background |
| Active Connection | 2-stop radial ripple pulse |
| Navigation | Spring transition using signature curve |

---

## 10. Do's and Don'ts

### ✅ Do
- Use asymmetrical margins (e.g., `24px left, 32px right`) for headlines
- Use `Plus Jakarta Sans` for all micro-copy (ensures legibility during high-vibration driving)
- Use backdrop blurs on all navigation bars
- Define boundaries through color/space shifts, not lines
- Use `on_surface` (`#131B2E`) tint for all shadows and dark text

### ❌ Don't
- Use pure black (`#000000`) for shadows or text
- Use sharp corners on any element
- Use standard Material dividers
- Use 1px solid borders for sectioning
- Use linear animation easing

---

## 11. Screens

| Screen ID | Dimensions | Notes |
|---|---|---|
| `16599cb2513345be9dfc95af157e1178` | 390 × 1366 | Long scroll screen |
| `45cec9acae9e423685e37ab3c238dd70` | 390 × 1182 | Mid-length screen |
| `691c536563f64b52b7c383a09c3f6618` | 390 × 884 | Standard screen |
| `82c30c71584745daa774c8873f4dcd81` | 390 × 884 | Standard screen |
| `ac75d230643c40e294ca8115ddb1e548` | 390 × 884 | Standard screen |
| `ece17b95cb1c40349e7e7ceda8ca66eb` | 390 × 1065 | Medium-long screen |
| `ef0ef4d56dc54b018a13ef201db2f166` | 390 × 964 | Medium screen |
| `ad3291eaed5f4d2d8ebd8ba6754665fd` | 1024 × 1024 | Asset/illustration |
| `4b102a2d03f94ac28f918e8005d293a0` | 1024 × 1024 | Asset/illustration (hidden) |

---

*Generated from Stitch Project `6098751496146156991` — Parallel Drive UI/UX*
