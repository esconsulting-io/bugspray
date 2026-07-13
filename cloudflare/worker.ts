import { Container, getContainer } from "@cloudflare/containers";
import { env } from "cloudflare:workers";

interface BugsprayEnv {
  BUGSPRAY_ADMIN_PASSWORD: string;
  BUGSPRAY_CONTAINER: DurableObjectNamespace<BugsprayContainer>;
  QA_SUITE_PUBLIC_URL: string;
  QA_SUITE_TOKEN: string;
}

const bindings = env as BugsprayEnv;

export class BugsprayContainer extends Container {
  defaultPort = 3737;
  envVars = {
    BUGSPRAY_ADMIN_PASSWORD: bindings.BUGSPRAY_ADMIN_PASSWORD,
    QA_SUITE_PUBLIC_URL: bindings.QA_SUITE_PUBLIC_URL,
    QA_SUITE_TOKEN: bindings.QA_SUITE_TOKEN
  };
}

export default {
  fetch(request: Request, requestBindings: BugsprayEnv) {
    return getContainer(requestBindings.BUGSPRAY_CONTAINER).fetch(request);
  }
};
