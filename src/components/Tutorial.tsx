'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * @description In-app interactive tutorial: a slide-based walkthrough of
 * how to read and use the explorer, launched from a HUD header button.
 * Deeper than the first-run <Onboarding /> overlay (which only covers
 * basic controls): this explains what the DATASETS are, what the
 * numbers and badges mean, and how the analysis tools work. It is
 * skippable at any point (Esc, backdrop, SKIP) and re-openable forever
 * from the same button.
 *
 * Auto-opens ONCE, on the first visit where it hasn't been seen yet
 * (issue #25: the content existed but nobody found the "? TUTORIAL"
 * button). Two rules keep that from being obnoxious:
 *   - It never stacks on <Onboarding />. The tutorial is a z-index-200
 *     modal and Onboarding is 100, so showing both would bury the
 *     welcome screen under a 10-slide walkthrough. The `autoOpen` prop
 *     is what HUD uses to sequence them: Onboarding first, tutorial
 *     immediately after it is dismissed.
 *   - Dismissal is persisted under TUTORIAL_KEY on CLOSE, not on mount
 *     — mirroring Onboarding's semantics, so a first-time user who
 *     reloads without dismissing still gets it next time.
 */

/**
 * @description LocalStorage key recording that the user has seen (and
 * dismissed) the tutorial at least once. Deliberately SEPARATE from
 * HUD's `sae:onboarded:v1` rather than a second value on that key: the
 * two overlays are versioned independently, so bumping one to `v2`
 * must not silently re-trigger the other. Exported so the E2E suite can
 * seed it without hardcoding the string.
 */
export const TUTORIAL_KEY = 'sae:tutorial-seen:v1'

/** @description One tutorial slide: heading plus rendered body. */
interface Slide {
  title: string
  body: React.ReactNode
}

/** @description Small inline color swatch used in legends. */
function Dot({ color }: { color: string }) {
  return (
    <span
      style={{
        display: 'inline-block',
        width: 8,
        height: 8,
        borderRadius: 4,
        background: color,
        marginRight: 8,
        verticalAlign: 'middle',
      }}
    />
  )
}

/**
 * @description Inline mock of a data-source badge, reusing the real
 * badges' visual language so the slide teaches the exact chips the user
 * will see in the AnomalyPanel.
 * @param label Badge text.
 * @param color Text/border color.
 * @returns Small inline chip.
 */
function BadgeMock({ label, color }: { label: string; color: string }) {
  return (
    <span
      style={{
        display: 'inline-block',
        fontSize: 8,
        letterSpacing: 1.5,
        padding: '2px 6px',
        borderRadius: 3,
        border: `1px solid ${color}99`,
        background: `${color}22`,
        color,
        fontWeight: 700,
        whiteSpace: 'nowrap',
        marginRight: 6,
      }}
    >
      {label}
    </span>
  )
}

/** @description Shared paragraph style for slide bodies. */
const P: React.CSSProperties = {
  fontSize: 11,
  lineHeight: 1.7,
  color: 'rgba(255,255,255,0.75)',
  margin: '0 0 12px',
}

/** @description Emphasis span used for key terms inside slide copy. */
function Em({ children, color = '#4cc9f0' }: { children: React.ReactNode; color?: string }) {
  return <span style={{ color, fontWeight: 700 }}>{children}</span>
}

/**
 * @description The tutorial deck. Order goes from "what am I looking
 * at" (the datasets, the numbers) to "how do I use it" (navigation,
 * radar, light curves) to "what do I do with a find" (reporting).
 */
const SLIDES: Slide[] = [
  {
    title: 'TWO VERY DIFFERENT DATASETS',
    body: (
      <>
        <p style={P}>
          The dense red <Em color="#ff4d6d">blob</Em>{' '}is the{' '}
          <Em>Kepler mission&apos;s field of view</Em>{' '}— a fixed patch of
          ~115 square degrees near Cygnus/Lyra that NASA&apos;s Kepler
          space telescope stared at continuously. It never moved: every
          Kepler discovery lives inside that one patch, which is why the
          anomaly markers cluster there so densely.
        </p>
        <p style={P}>
          The scattered background stars are a different dataset
          entirely: the <Em>Hipparcos catalog</Em>{' '}— ESA&apos;s (not
          NASA&apos;s) whole-sky survey of ~118,000 stars. They give you
          the real sky to navigate, but they are not anomaly candidates.
        </p>
        <p style={P}>
          Scattered <Em color="#00e5ff">cyan markers</Em>{' '}across the whole
          sky are TESS targets — NASA&apos;s successor mission, which
          scans the entire sky instead of one patch.
        </p>
        <p style={P}>
          <Em color="#a855f7">Violet markers</Em>{' '}along a broad band are{' '}
          <Em>K2</Em>{' '}targets — Kepler&apos;s second life after two
          reaction wheels failed. Unable to hold the original field, it
          observed a series of ~80-day campaigns along the{' '}
          <Em>ecliptic</Em>, so K2 candidates trace that path across the
          sky rather than clustering in one patch.
        </p>
      </>
    ),
  },
  {
    title: 'WHERE THIS SKY IS, IN YOUR SKY',
    body: (
      <>
        <p style={P}>
          That dense red <Em color="#ff4d6d">blob</Em>{' '}isn&apos;t abstract:
          it&apos;s a real patch of sky near <Em>Cygnus</Em>{' '}and{' '}
          <Em>Lyra</Em>. If you stepped outside on a clear{' '}
          <Em>summer</Em>{' '}night in the <Em>northern hemisphere</Em>{' '}— around
          July — that patch would be almost straight{' '}
          <Em>overhead at midnight</Em>. Kepler&apos;s field is far north
          (declination ~+44°), so this is a northern-summer sky.
        </p>
        <p style={P}>
          Two different facts decide when and where any star is visible,
          and it&apos;s easy to mix them up:
        </p>
        <p style={{ ...P, lineHeight: 2 }}>
          <Em color="#4cc9f0">WHEN</Em>{' '}— set by the star&apos;s{' '}
          <Em>right ascension</Em>. It picks the month the star is up all
          night, and that&apos;s the same month everywhere on Earth.
          <br />
          <Em color="#4cc9f0">HOW HIGH / WHETHER</Em>{' '}— set by the
          star&apos;s <Em>declination</Em>{' '}(how far north or south it is).
          A far-north star rides high for northern observers and skims —
          or never clears — the horizon for southern ones.
        </p>
        <p style={P}>
          So the panel&apos;s visibility line reads like a short story: it
          names the season this star owns the night sky, then tells you
          how it behaves depending on which hemisphere you&apos;re
          standing in. A southern-sky target flips the whole thing — best
          on a southern-summer night, high for southern observers.
        </p>
      </>
    ),
  },
  {
    title: 'WHAT THE COUNTERS COUNT',
    body: (
      <>
        <p style={P}>
          The bottom-left card — <Em color="#ff4d6d">KEPLER</Em>{' '}/{' '}
          <Em color="#00e5ff">TESS</Em>{' '}/{' '}<Em color="#a855f7">K2</Em>{' '}—
          counts <Em>unique anomaly-candidate stars</Em>{' '}from NASA&apos;s
          KOI, TOI and K2 candidate catalogs (one count per star even when
          a star hosts several candidates — K2 is the smallest of the
          three, ~1,300 host stars).
        </p>
        <p style={P}>
          It is <Em color="#f4a261">not</Em>{' '}the number of stars on
          screen — the rendered sky holds ~118,000 Hipparcos stars. The
          counters answer &quot;how many stars have a documented candidate
          worth investigating?&quot;, not &quot;how many stars exist here?&quot;.
        </p>
        <p style={P}>
          All three catalogs are filtered to objects still considered{' '}
          <Em>viable candidates</Em>. Entries the archives have since ruled
          out — false positives, false alarms, refuted candidates — are
          excluded from the counters <Em>and from search</Em>. So a specific
          KOI, TOI or EPIC number you look up from an external source may simply
          not be here, and that absence is itself the archive&apos;s verdict,
          not a gap in the data.
        </p>
      </>
    ),
  },
  {
    title: 'DATA SOURCE BADGES',
    body: (
      <>
        <p style={P}>
          Every light curve declares where it came from, next to the star
          name:
        </p>
        <p style={{ ...P, lineHeight: 2.2 }}>
          <BadgeMock label="REAL DATA" color="#4ade80" />{' '}actual
          Kepler/TESS photometry fetched live from NASA&apos;s MAST
          archive.
          <br />
          <BadgeMock label="DATA UNAVAILABLE" color="#9ca3af" />{' '}the fetch
          failed or the star was never observed — nothing fake is shown
          in its place.
          <br />
          <BadgeMock label="DEV/SYNTHETIC" color="#f4a261" />{' '}a
          development-only stand-in curve. Loud on purpose so it can
          never be mistaken for real data.
          <br />
          <BadgeMock label="PARTIAL 11/17 QUARTERS" color="#f4a261" />{' '}the
          archive served fewer observation segments than exist.
        </p>
        <p style={P}>
          Partial data gets <Em>flagged rather than hidden</Em>{' '}because an
          incomplete curve can genuinely mislead the analysis — a
          truncated curve can look sparse or irregular when the full one
          is periodic. You should see that data is missing instead of
          trusting an incomplete verdict.
        </p>
      </>
    ),
  },
  {
    title: 'FINDING YOUR WAY',
    body: (
      <>
        <p style={P}>
          <Em>Search</Em>{' '}(header field) finds any catalog star by id or
          name — KIC 8462852, K00931.01, TOI 5523.02, Tabby&apos;s Star.
        </p>
        <p style={P}>
          <Em>Click a star</Em>{' '}to open its analysis panel. In dense
          fields a small popover lists every star under your cursor so
          you can pick the one you meant. Drag rotates the view; scroll
          zooms (it narrows the field of view, telescope-style).
        </p>
        <p style={P}>
          <Em>Quadrants</Em>{' '}(bottom-right, zoomed in): the Kepler field
          is gridded A1–F6 with per-quadrant counts — click to fly there.{' '}
          <Em>Flag</Em>{' '}interesting stars with the ★ in the panel; they
          get a white ring in the sky and live in the FLAGGED list.
          Visited anomalies dim so unexplored ones stand out.
        </p>
        <p style={P}>
          Two buttons chase different goals.{' '}
          <Em>GO TO NEAREST ANOMALY</Em>{' '}finds the mathematically closest
          anomaly to whatever star you have selected, anywhere in the sky —
          it will fly you across the map if that is where the nearest one
          is. <Em>NEXT ANOMALY ▸</Em>{' '}stays local: it cycles through
          anomalies already visible on screen, ranked by NASA&apos;s score,
          keeping your current zoom rather than closing in on each one.
        </p>
        <p style={P}>
          The <Em>constellation name</Em>{' '}in the header (top right) tells
          you where you&apos;re pointed in the real sky.
        </p>
      </>
    ),
  },
  {
    title: 'THE SKY RADAR',
    body: (
      <>
        <p style={P}>
          As light curves get analyzed, anomaly markers gain a tint
          showing the measured pattern of their data — a map of what has
          been looked at and what it looked like:
        </p>
        <p style={{ ...P, lineHeight: 2.1 }}>
          <Dot color="#ff2ea6" />
          <Em color="#ff2ea6">IRREGULAR</Em>{' '}— dips that don&apos;t repeat
          cleanly. Worth a closer look.
          <br />
          <Dot color="#4ade80" />
          <Em color="#4ade80">PERIODIC · UNIFORM</Em>{' '}— dips repeat at a
          steady interval with consistent depth.
          <br />
          <Dot color="#facc15" />
          <Em color="#facc15">HIGH VARIABILITY</Em>{' '}— the baseline itself
          is noisy; dips there are hard to trust.
          <br />
          <Dot color="rgba(255,255,255,0.35)" />
          <Em color="rgba(255,255,255,0.7)">no tint</Em>{' '}— not yet
          analyzed, or too little signal to characterize.
        </p>
        <p style={P}>
          These labels describe the <Em>shape of the data</Em>, never its
          cause — the app measures, you interpret.
        </p>
      </>
    ),
  },
  {
    title: 'READING A LIGHT CURVE',
    body: (
      <>
        <p style={P}>
          VIEW LIGHT CURVE opens the fullscreen viewer: the star&apos;s
          brightness over years of observation. Dips are marked and
          scored; the top-left readout lists the measured profile.
        </p>
        <p style={{ ...P, lineHeight: 2 }}>
          <Em>Scroll</Em>{' '}— zoom time around the cursor ·{' '}
          <Em>Shift+scroll</Em>{' '}— zoom flux
          <br />
          <Em>Drag</Em>{' '}— pan · <Em>Click a dip marker</Em>{' '}— pin it and
          zoom to it
          <br />
          <Em>Double-click</Em>{' '}— reset to the full view
        </p>
        <p style={P}>
          Black bands are <Em>observation gaps</Em>{' '}(telescope
          reorientation), not missing files — hover one for details. The
          minimap strip below shows where you are in the full recording.
        </p>
      </>
    ),
  },
  {
    title: 'A SECOND KIND OF EVIDENCE',
    body: (
      <>
        <p style={P}>
          A light curve tells you <Em>when</Em>{' '}the star dimmed and{' '}
          <Em>how much</Em>. It cannot tell you <Em>where</Em>{' '}the dimming
          came from. In a crowded field the light of several stars falls
          into the same pixels, so a dip recorded on your target may
          actually belong to a neighbor blended with it.
        </p>
        <p style={P}>
          <Em>Pixel-level vetting</Em>{' '}answers that second question. It
          downloads the raw camera pixels around the star and compares
          images taken during the dimming against images taken outside it,
          measuring whether the light that went missing came from the
          target&apos;s own position or from somewhere slightly offset.
        </p>
        <p style={P}>
          It runs <Em>only when you ask</Em>{' '}— the button in the light
          curve viewer. Each check pulls tens of megabytes of pixel data
          from NASA&apos;s archive and takes ten seconds to a minute, which
          is far too heavy to run automatically on every star you click.
        </p>
        <p style={P}>
          Sometimes it <Em color="#f4a261">refuses to answer</Em>. On a very
          bright star the pixels saturate and light bleeds along the
          detector&apos;s columns, making any position measurement
          meaningless. The check reports that it declined rather than
          returning a number it can&apos;t stand behind — the same rule as
          the rest of the app: <Em>say what is missing, never fill the gap
          with something invented</Em>.
        </p>
      </>
    ),
  },
  {
    title: 'FOUR INSTRUMENTS, NEVER MERGED',
    body: (
      <>
        <p style={P}>
          Some of what the panel shows you does not come from the light
          curve at all. <Em>NASA&apos;s score</Em>{' '}is that archive&apos;s
          own vetting verdict, computed by a different pipeline from the dip
          detector and period search in this app.
        </p>
        <p style={P}>
          They are deliberately <Em>never combined into one number</Em>. A
          low NASA score sitting next to busy local detections is not a
          contradiction — it is two instruments measuring different things,
          and collapsing them would destroy the meaning of both.
        </p>
        <p style={P}>
          <Em>Gaia DR3</Em>{' '}adds a third reading, when the star has one:
          how well its position fits a single star moving alone{' '}
          <Em>(RUWE)</Em>, whether its velocity shifts between visits, and
          whether Gaia&apos;s own variability processing flagged it.
        </p>
        <p style={P}>
          Read the Gaia rows as <Em color="#f4a261">prompts, not verdicts</Em>.
          An elevated RUWE is consistent with an unseen companion without
          confirming one — and &quot;not flagged as variable&quot; is{' '}
          <Em>not</Em>{' '}a statement that the star is steady. Gaia DR3 makes
          no &quot;constant&quot; determination, and several famous variables
          sit unflagged there.
        </p>
        <p style={P}>
          Where a reading is <Em>missing</Em>{' '}it says so in those words.
          &quot;Not evaluated — no spectroscopic data&quot; means{' '}
          <Em>the check could not run</Em>, which is a different thing from
          the check running and finding nothing.
        </p>
        <p style={P}>
          Occasionally the automatic classification of a curve{' '}
          <Em color="#f4a261">gives up</Em>{' '}— you will see &quot;could not
          classify this light curve — the analysis timed out.&quot; The
          measurement is abandoned, never guessed at; the curve itself is
          still shown to you unchanged, exactly as the archive served it.
        </p>
      </>
    ),
  },
  {
    title: 'REPORT WHAT YOU FIND',
    body: (
      <>
        <p style={P}>
          Found something odd? The panel&apos;s report buttons link to
          real <Em>citizen-science platforms</Em>{' '}— Zooniverse, the NASA
          Exoplanet Archive, and the SETI Institute. They open externally;
          reporting is manual for now (the app doesn&apos;t submit
          anything on your behalf).
        </p>
        <p style={P}>
          That&apos;s the whole loop: navigate the real sky, let the
          radar route your attention, inspect real photometry, and hand
          your find to the people who verify these things. The app never
          says &quot;planet&quot; or &quot;false positive&quot; — the
          measurements are yours to interpret and report.
        </p>
      </>
    ),
  },
]

/**
 * @description Header button + slide-deck overlay. The button lives in
 * the HUD header next to the search field; the overlay is a fixed
 * full-screen modal above the HUD. Esc / backdrop / SKIP dismiss it at
 * any slide; ←/→ navigate; state resets to slide 0 on every open so a
 * re-open always starts from the top.
 * @param autoOpen When true, the tutorial may open itself once (issue
 * #25). HUD passes true only when <Onboarding /> is not on screen, so
 * the two overlays never stack. Whether it ACTUALLY opens is still
 * gated on `TUTORIAL_KEY` being unset, so it fires at most once per
 * browser.
 * @returns The launcher button and, while open, the tutorial overlay.
 */
export default function TutorialLauncher({ autoOpen = false }: { autoOpen?: boolean } = {}) {
  const [open, setOpen] = useState(false)
  const [slide, setSlide] = useState(0)
  // Guards against re-opening within one session after the user closes
  // it: `close` writes TUTORIAL_KEY, but a re-render racing that write
  // (or a storage throw in private mode) must not re-trigger the effect.
  const autoOpenedRef = useRef(false)

  const openTutorial = useCallback(() => {
    setSlide(0)
    setOpen(true)
  }, [])

  const close = useCallback(() => {
    setOpen(false)
    // Persist on CLOSE, not on mount — same rule as Onboarding, so a
    // first-time user who reloads mid-tutorial still gets it next time.
    // Every dismissal path (Esc, backdrop, SKIP, the final button)
    // routes through here, so one write covers all of them.
    try { localStorage.setItem(TUTORIAL_KEY, '1') } catch { /* private mode — skip persistence */ }
  }, [])

  // First-visit auto-open (issue #25). Runs when HUD says the coast is
  // clear (Onboarding dismissed or never needed). An existing user —
  // ONBOARDING_KEY already set from a previous visit, TUTORIAL_KEY never
  // set — satisfies this on their next load with no special case.
  useEffect(() => {
    if (!autoOpen || autoOpenedRef.current) return
    try {
      if (localStorage.getItem(TUTORIAL_KEY)) return
    } catch {
      // localStorage unavailable (private mode): don't auto-open, since
      // we'd have no way to remember the dismissal and would reopen on
      // every navigation.
      return
    }
    autoOpenedRef.current = true
    openTutorial()
  }, [autoOpen, openTutorial])

  // Keyboard: Esc closes, arrows navigate. Bound only while open.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
      else if (e.key === 'ArrowRight') setSlide(s => Math.min(SLIDES.length - 1, s + 1))
      else if (e.key === 'ArrowLeft') setSlide(s => Math.max(0, s - 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, close])

  const last = slide === SLIDES.length - 1

  return (
    <>
      <button
        onClick={openTutorial}
        title="How to use this app"
        style={{
          pointerEvents: 'auto',
          background: 'rgba(0,0,0,0.6)',
          border: '1px solid rgba(76,201,240,0.35)',
          borderRadius: 4,
          color: '#4cc9f0',
          fontFamily: 'inherit',
          fontSize: 10,
          letterSpacing: 1.5,
          padding: '7px 12px',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        ? TUTORIAL
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Tutorial"
          onClick={close}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 200,
            background: 'rgba(0,0,0,0.75)',
            backdropFilter: 'blur(3px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'auto',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              width: 560,
              maxWidth: 'calc(100vw - 48px)',
              maxHeight: 'calc(100vh - 96px)',
              overflowY: 'auto',
              background: 'rgba(5,8,14,0.97)',
              border: '1px solid rgba(76,201,240,0.3)',
              borderRadius: 8,
              padding: '22px 26px 18px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
              <div style={{ fontSize: 8, color: 'rgba(255,255,255,0.4)', letterSpacing: 2 }}>
                TUTORIAL · {slide + 1}/{SLIDES.length}
              </div>
              <button
                onClick={close}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'rgba(255,255,255,0.4)',
                  fontSize: 9,
                  letterSpacing: 1.5,
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                }}
              >
                SKIP ✕
              </button>
            </div>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'white', letterSpacing: 2, margin: '8px 0 14px' }}>
              {SLIDES[slide].title}
            </div>
            {SLIDES[slide].body}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 16 }}>
              {/* Progress dots — click to jump. */}
              <div style={{ display: 'flex', gap: 6 }}>
                {SLIDES.map((s, i) => (
                  <button
                    key={s.title}
                    onClick={() => setSlide(i)}
                    aria-label={`Slide ${i + 1}`}
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 4,
                      border: 'none',
                      padding: 0,
                      cursor: 'pointer',
                      background: i === slide ? '#4cc9f0' : 'rgba(255,255,255,0.18)',
                    }}
                  />
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {slide > 0 && (
                  <button
                    onClick={() => setSlide(s => s - 1)}
                    style={{
                      background: 'none',
                      border: '1px solid rgba(255,255,255,0.2)',
                      borderRadius: 4,
                      color: 'rgba(255,255,255,0.6)',
                      fontFamily: 'inherit',
                      fontSize: 10,
                      letterSpacing: 1.5,
                      padding: '6px 12px',
                      cursor: 'pointer',
                    }}
                  >
                    ◂ BACK
                  </button>
                )}
                <button
                  onClick={() => (last ? close() : setSlide(s => s + 1))}
                  style={{
                    background: 'rgba(76,201,240,0.15)',
                    border: '1px solid rgba(76,201,240,0.5)',
                    borderRadius: 4,
                    color: '#4cc9f0',
                    fontFamily: 'inherit',
                    fontSize: 10,
                    letterSpacing: 1.5,
                    padding: '6px 14px',
                    cursor: 'pointer',
                    fontWeight: 700,
                  }}
                >
                  {last ? 'GOT IT ✓' : 'NEXT ▸'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
