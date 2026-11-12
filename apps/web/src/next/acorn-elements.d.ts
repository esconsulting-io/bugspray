import type { DetailedHTMLProps, HTMLAttributes } from "react";

// Acorn ships native custom elements without JSX declarations; their attributes are documented per element.
type AcornElementProps = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
  [attribute: string]: unknown;
};

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      [tag: `acorn-${string}`]: AcornElementProps;
    }
  }
}
