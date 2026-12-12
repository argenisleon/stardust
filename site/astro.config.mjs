// The documentation site, published to GitHub Pages by .github/workflows/docs.yml.
// Its pages come from ../docs (English), ../docs/es (Spanish) and ../README.md
// (the home page), copied into src/content/docs by scripts/sync-docs.ts.
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import mermaid from "astro-mermaid";

const group = (label, es, slugs) => ({ label, translations: { es }, items: slugs });

export default defineConfig({
  site: "https://argenisleon.github.io",
  base: "/stardust",
  integrations: [
    mermaid({ autoTheme: true }),
    starlight({
      title: "stardust",
      description: "Talk to your AI agent. Get multi-cloud Kubernetes that survives a provider outage.",
      defaultLocale: "root",
      locales: {
        root: { label: "English", lang: "en" },
        es: { label: "Español", lang: "es" },
      },
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/argenisleon/stardust" }],
      editLink: { baseUrl: "https://github.com/argenisleon/stardust/edit/master/docs/" },
      sidebar: [
        group("Start", "Empezar", ["first-deployment", "user-flow", "infra-map", "tokens", "inventory"]),
        group("Providers", "Proveedores", ["digitalocean", "vultr", "google-cloud", "aws"]),
        group("Platform", "Plataforma", ["platform", "apps", "environments", "volumes", "postgresql", "mysql", "redis", "convex", "cache"]),
        group("Surviving a cloud", "Sobrevivir a una nube", ["standby", "cold-standby", "witness", "monitor", "telemetry"]),
        group("Teams", "Equipos", ["remote-access", "ci"]),
        group("Tests", "Pruebas", ["tests"]),
      ],
    }),
  ],
});
