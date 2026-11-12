import * as Acorn from "@esconsulting-io/acorn-ui-elements";
import "@esconsulting-io/acorn-ui-elements/styles.css";
import "@fontsource-variable/inter";
import "./next.css";

// The elements the new view composes. Register before it renders so React assigns element properties rather than string attributes.
const registrations = [
  "registerAppLayout",
  "registerAvatar",
  "registerBadge",
  "registerBox",
  "registerBreadcrumb",
  "registerButton",
  "registerButtonGroup",
  "registerCheckbox",
  "registerContentSection",
  "registerDialog",
  "registerDisclosure",
  "registerDrawer",
  "registerEmptyState",
  "registerFileUpload",
  "registerFilterBar",
  "registerFilterSet",
  "registerForm",
  "registerFormField",
  "registerHeading",
  "registerInformationList",
  "registerInlineAlert",
  "registerInput",
  "registerKbd",
  "registerList",
  "registerListItem",
  "registerLoadingIndicator",
  "registerMainContent",
  "registerMainWorkArea",
  "registerMenu",
  "registerMenuItem",
  "registerMetric",
  "registerMetricGrid",
  "registerMetricTile",
  "registerNavigation",
  "registerNavigationGroup",
  "registerPagination",
  "registerPanel",
  "registerSearchInput",
  "registerSelect",
  "registerSkeleton",
  "registerSplitLayout",
  "registerStack",
  "registerSurfaceHeader",
  "registerSwitch",
  "registerTable",
  "registerTabs",
  "registerText",
  "registerTextArea",
  "registerTooltip"
] as const satisfies ReadonlyArray<keyof typeof Acorn>;

registrations.forEach((name) => Acorn[name]());
