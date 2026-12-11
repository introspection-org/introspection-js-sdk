import Link from "next/link";

/**
 * Landing page — one route per auth mode. The decision table mirrors the
 * "Choosing a mode" guide at https://docs.introspection.dev: who you are →
 * which mode. Each row links to a page that runs that flow end-to-end.
 */
type Need = "tunnel" | "supabase";

const NEEDS: Record<Need, string> = {
  tunnel: "The platform calls this app: run pnpm tunnel first.",
  supabase: "Your own Supabase project: run pnpm run setup:supabase.",
};

const MODES: {
  href: string;
  who: string;
  name: string;
  hint: string;
  /** What the mode needs beyond `pnpm dev`, shown as badges. */
  needs?: Need[];
}[] = [
  {
    href: "/service-account",
    who: "No end users: a server or CI job",
    name: "Service account",
    hint: "Client credentials with a server-side secret",
  },
  {
    href: "/spa",
    who: "People sign in on Introspection's hosted login",
    name: "SPA",
    hint: "Authorization code + PKCE, optionally brokering your IdP",
  },
  {
    href: "/idjag",
    who: "Your IdP grants an agent access for a person",
    name: "ID-JAG",
    hint: "Your IdP signs an Identity Assertion Authorization Grant per person",
    needs: ["tunnel"],
  },
  {
    href: "/wag",
    who: "You run agents and vouch for them",
    name: "WAG",
    hint: "Your platform signs a Workload Authorization Grant per agent",
    needs: ["tunnel"],
  },
  {
    href: "/jwks",
    needs: ["supabase"],
    who: "You have your own IdP: Supabase, Auth0, any JWKS issuer",
    name: "JWKS",
    hint: "Your IdP's token, verified against its published JWKS",
  },
];

export default function Home() {
  return (
    <main>
      <h1>Introspection sample auth</h1>
      <p className="subtitle">
        Five ways an application signs in to Introspection, from the simplest to
        run: pick the one that matches who you are. See{" "}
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
                {m.needs?.map((need) => (
                  <span
                    key={need}
                    className={`badge badge-${need}`}
                    title={NEEDS[need]}
                  >
                    {need}
                  </span>
                ))}
              </span>
              <span className="mode-hint">{m.who}</span>
              <span className="mode-hint">{m.hint}</span>
            </Link>
          ))}
        </div>
        {(Object.keys(NEEDS) as Need[]).map((need) => (
          <p key={need} className="field-help">
            <span className={`badge badge-${need}`}>{need}</span> {NEEDS[need]}
          </p>
        ))}
      </div>
    </main>
  );
}
