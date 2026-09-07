import type { Config } from "tailwindcss";

export default {
  content: ["./apps/web/index.html", "./apps/web/src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      borderRadius: { md: "var(--afui-radius-md)", lg: "var(--afui-radius-lg)" },
      colors: {
        slate: {
          50: "var(--afui-panel-alt)",
          100: "var(--afui-panel-alt)",
          200: "var(--afui-border)",
          300: "var(--afui-border)",
          400: "var(--afui-muted)",
          500: "var(--afui-muted)",
          600: "var(--afui-muted)",
          700: "var(--afui-text)",
          800: "var(--afui-text)",
          900: "var(--afui-text)",
          950: "var(--afui-text)"
        },
        border: "hsl(214 32% 91%)",
        background: "hsl(0 0% 100%)",
        foreground: "hsl(222 47% 11%)",
        muted: "hsl(210 40% 96%)",
        "muted-foreground": "hsl(215 16% 47%)"
      }
    }
  },
  plugins: []
} satisfies Config;
