import Link from "next/link";

/**
 * Landing page — one route per auth mode. The decision table mirrors the
 * "Choosing a mode" guide at https://docs.introspection.dev: who you are →
 * which mode. Each row links to a page that runs that flow end-to-end.
 */
const MODES: {
  href: string;
  who: string;
  name: string;
  hint: string;
  /** The platform calls this app, so a hosted stack needs `pnpm tunnel`. */
  tunnel?: boolean;
}[] = [
  {
    href: "/jwks",
    who: "You have your own IdP: Supabase, Auth0, any JWKS issuer",
    name: "JWKS",
    hint: "Your IdP's token, verified against its published JWKS",
  },
  {
    href: "/spa",
    who: "People sign in on Introspection's hosted login",
    name: "SPA",
    hint: "Authorization code + PKCE, optionally brokering your IdP",
  },
  {
    href: "/service-account",
    who: "No end users: a server or CI job",
    name: "Service account",
    hint: "Client credentials with a server-side secret",
  },
  {
    href: "/wag",
    who: "You run agents and vouch for them",
    name: "WAG",
    hint: "Your platform signs a Workload Authorization Grant per agent",
    tunnel: true,
  },
  {
    href: "/idjag",
    who: "Your IdP grants an agent access for a person",
    name: "ID-JAG",
    hint: "Your IdP signs an Identity Assertion Authorization Grant per person",
    tunnel: true,
  },
];

export default function Home() {
  return (
    <main>
      <h1>Introspection sample auth</h1>
      <p className="subtitle">
        Five ways an application signs in to Introspection: pick the one that
        matches who you are. See{" "}
        <a
          href="https://docs.introspection.dev"
          target="_blank"
          rel="noreferrer"
        >
          docs.introspection.dev
        </a>
        .
      </p>

      <div className="card">
        <div className="step">Choosing a mode</div>
        <div className="modes" style={{ flexDirection: "column" }}>
          {MODES.map((m) => (
            <Link
              key={m.href}
              href={m.href}
              className="mode-btn"
              style={{ textDecoration: "none" }}
            >
              <span className="mode-name">
                {m.name}
                {m.tunnel && (
                  <span
                    className="badge"
                    title="The platform calls this app, so against a hosted stack run pnpm tunnel first"
                  >
                    tunnel
                  </span>
                )}
              </span>
              <span className="mode-hint">{m.who}</span>
              <span className="mode-hint">{m.hint}</span>
            </Link>
          ))}
        </div>
        <p className="field-help">
          A mobile or desktop app uses a <code>native</code> application
          instead: see <code>examples/api/native-email-code.ts</code>.
        </p>
        <p className="field-help">
          <span className="badge">tunnel</span> The platform calls this app, so
          against a hosted stack run <code>pnpm tunnel</code> first.
        </p>
      </div>
    </main>
  );
}
