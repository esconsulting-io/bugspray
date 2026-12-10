import type { ReactNode } from "react";
import { BugOff } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui";

export function SignInCard({ description, children }: { description: ReactNode; children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-8">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <BugOff aria-hidden="true" className="h-6 w-6 shrink-0 text-red-600" /> bugspray
          </CardTitle>
          <CardDescription className="break-words pt-1 text-sm text-slate-600">{description}</CardDescription>
        </CardHeader>
        <CardContent className="gap-3">{children}</CardContent>
      </Card>
    </main>
  );
}
