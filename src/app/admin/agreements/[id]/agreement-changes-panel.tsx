"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Clock, AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import type { AgreementChangeView } from "@/lib/agreement-changes";
import {
  approveAgreementChangeAction,
  rejectAgreementChangeAction,
} from "../change-actions";

const fmtDate = (value: string | null) =>
  value
    ? new Date(value).toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      })
    : "-";

const fmtDateTime = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "-";

// ---------------------------------------------------------------------------
// Pending request (approve / reject)
// ---------------------------------------------------------------------------
export function PendingChangeCard({
  change,
  canApprove,
  isOwnRequest,
  isSuperAdmin,
}: {
  change: AgreementChangeView;
  canApprove: boolean;
  isOwnRequest: boolean;
  isSuperAdmin: boolean;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");

  const blockedSelf = isOwnRequest && !isSuperAdmin;

  const approve = async () => {
    setBusy("approve");
    const result = await approveAgreementChangeAction(change.id);
    setBusy(null);
    toast({
      title: result.success ? "Change approved" : "Could not approve",
      description: result.success ? result.message : result.error,
      variant: result.success ? "default" : "destructive",
    });
    if (result.success) router.refresh();
  };

  const reject = async () => {
    setBusy("reject");
    const result = await rejectAgreementChangeAction(change.id, rejectReason);
    setBusy(null);
    toast({
      title: result.success ? "Change rejected" : "Could not reject",
      description: result.success
        ? "The requester was notified with your reason."
        : result.error,
      variant: result.success ? "default" : "destructive",
    });
    if (result.success) router.refresh();
  };

  return (
    <Card className="mb-6 border-amber-300 bg-amber-50/40 shadow">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-lg">
          <Clock className="h-5 w-5 text-amber-600" />
          Change waiting for approval
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          Requested by <strong>{change.requestedBy ?? "Unknown"}</strong> on{" "}
          {fmtDateTime(change.createdAt)}. Until it is approved, bills use the
          current values.
        </p>
        <ul className="space-y-1">
          {change.fields.map((f) => (
            <li key={f.label}>
              <strong>{f.label}:</strong> {f.oldValue} →{" "}
              <strong>{f.newValue}</strong>
            </li>
          ))}
        </ul>
        <p>
          <strong>Effective date:</strong> {fmtDate(change.effectiveDate)}
          {change.firstBillDate && (
            <>
              {" "}
              · <strong>First bill affected:</strong>{" "}
              {fmtDate(change.firstBillDate)}
            </>
          )}
        </p>
        <p>
          <strong>Reason:</strong> {change.reason}
        </p>
        {change.warnings.length > 0 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">
            <p className="flex items-center gap-2 font-medium">
              <AlertTriangle className="h-4 w-4" /> Warnings
            </p>
            <ul className="list-disc pl-5 mt-1 space-y-1">
              {change.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </div>
        )}

        {canApprove ? (
          blockedSelf ? (
            <p className="text-muted-foreground">
              You requested this change, so another approver must review it.
            </p>
          ) : rejecting ? (
            <div className="space-y-2">
              <Textarea
                rows={2}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="Reason for rejecting (sent to the requester)"
              />
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  onClick={reject}
                  disabled={busy !== null || rejectReason.trim().length < 3}
                >
                  {busy === "reject" && (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  )}
                  Confirm rejection
                </Button>
                <Button variant="outline" onClick={() => setRejecting(false)}>
                  Back
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex gap-2 pt-1">
              <Button onClick={approve} disabled={busy !== null}>
                {busy === "approve" && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                Approve
              </Button>
              <Button
                variant="outline"
                onClick={() => setRejecting(true)}
                disabled={busy !== null}
              >
                Reject
              </Button>
            </div>
          )
        ) : (
          <p className="text-muted-foreground">
            Waiting for an approver to review this request.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// History tab
// ---------------------------------------------------------------------------
export function AgreementHistory({ changes }: { changes: AgreementChangeView[] }) {
  if (changes.length === 0) {
    return (
      <p className="text-sm text-muted-foreground py-6 text-center">
        No changes have been requested for this agreement yet.
      </p>
    );
  }

  return (
    <div className="border rounded-lg overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Status</TableHead>
            <TableHead>Change</TableHead>
            <TableHead>Effective</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead>Requested by</TableHead>
            <TableHead>Reviewed by</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {changes.map((c) => (
            <TableRow key={c.id}>
              <TableCell>
                {c.status === "Approved" && (
                  <Badge variant="secondary">
                    <CheckCircle2 className="mr-1 h-3 w-3 text-green-600" />
                    Approved
                  </Badge>
                )}
                {c.status === "Pending" && (
                  <Badge variant="outline">
                    <Clock className="mr-1 h-3 w-3" /> Pending
                  </Badge>
                )}
                {c.status === "Rejected" && (
                  <Badge variant="destructive">
                    <XCircle className="mr-1 h-3 w-3" /> Rejected
                  </Badge>
                )}
              </TableCell>
              <TableCell className="min-w-[220px]">
                <ul className="space-y-1">
                  {c.fields.map((f) => (
                    <li key={f.label} className="text-xs">
                      <strong>{f.label}:</strong> {f.oldValue} →{" "}
                      <strong>{f.newValue}</strong>
                    </li>
                  ))}
                </ul>
                {c.status === "Rejected" && c.rejectionReason && (
                  <p className="text-xs text-destructive mt-1">
                    Rejected: {c.rejectionReason}
                  </p>
                )}
              </TableCell>
              <TableCell className="text-xs whitespace-nowrap">
                {fmtDate(c.effectiveDate)}
                {c.firstBillDate && c.status !== "Rejected" && (
                  <div className="text-muted-foreground">
                    first bill {fmtDate(c.firstBillDate)}
                  </div>
                )}
              </TableCell>
              <TableCell className="text-xs max-w-[220px]">{c.reason}</TableCell>
              <TableCell className="text-xs whitespace-nowrap">
                {c.requestedBy ?? "-"}
                <div className="text-muted-foreground">
                  {fmtDateTime(c.createdAt)}
                </div>
              </TableCell>
              <TableCell className="text-xs whitespace-nowrap">
                {c.reviewedBy ?? "-"}
                <div className="text-muted-foreground">
                  {fmtDateTime(c.reviewedAt)}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
