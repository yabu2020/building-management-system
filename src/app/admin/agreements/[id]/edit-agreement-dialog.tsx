"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Pencil, AlertTriangle, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  previewAgreementChangeAction,
  requestAgreementChangeAction,
} from "../change-actions";

interface Props {
  agreementId: string;
  currentRent: number;
  currentEndDate: string | null; // YYYY-MM-DD
  currentAdditionalTerms: string | null;
  disabledReason?: string | null; // e.g. a change is already pending
}

const todayString = () => new Date().toISOString().slice(0, 10);

export function EditAgreementDialog({
  agreementId,
  currentRent,
  currentEndDate,
  currentAdditionalTerms,
  disabledReason,
}: Props) {
  const router = useRouter();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [rent, setRent] = useState(String(currentRent));
  const [endDate, setEndDate] = useState(currentEndDate ?? "");
  const [terms, setTerms] = useState(currentAdditionalTerms ?? "");
  const [effectiveDate, setEffectiveDate] = useState(todayString());
  const [reason, setReason] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [firstBillDate, setFirstBillDate] = useState<string | null>(null);
  const [rentChanged, setRentChanged] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const buildInput = () => ({
    agreementId,
    monthlyRentalPrice: rent.trim() === "" ? undefined : Number(rent),
    endDate: endDate || undefined,
    additionalTerms: terms,
    effectiveDate,
    reason,
  });

  // Live check: warnings + the date of the first bill that gets the new rent.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(async () => {
      const result = await previewAgreementChangeAction(buildInput());
      if (result.success) {
        setWarnings(result.warnings ?? []);
        setFirstBillDate(result.firstBillDate ?? null);
        setRentChanged(!!result.rentChanged);
        setCheckError(null);
      } else {
        setWarnings([]);
        setFirstBillDate(null);
        setCheckError(result.error ?? null);
      }
    }, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rent, endDate, terms, effectiveDate]);

  const handleSubmit = async () => {
    setIsSubmitting(true);
    const result = await requestAgreementChangeAction(buildInput());
    setIsSubmitting(false);
    if (result.success) {
      toast({
        title: "Change request submitted",
        description:
          "Nothing changes until an approver approves it. Bills keep the current values until then.",
      });
      setOpen(false);
      setReason("");
      router.refresh();
    } else {
      toast({
        title: "Could not submit",
        description: result.error,
        variant: "destructive",
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="outline"
          className="w-full sm:w-auto"
          disabled={!!disabledReason}
          title={disabledReason ?? undefined}
        >
          <Pencil className="mr-2 h-4 w-4" /> Edit Agreement
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit agreement terms</DialogTitle>
          <DialogDescription>
            The tenant, space, building and start date cannot be changed. Your
            request must be approved before anything changes.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-1">
            <Label htmlFor="rent">Monthly rent (Birr)</Label>
            <Input
              id="rent"
              type="number"
              min="0"
              step="0.01"
              value={rent}
              onChange={(e) => setRent(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="endDate">End date</Label>
            <Input
              id="endDate"
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="terms">Notes / additional terms</Label>
            <Textarea
              id="terms"
              rows={3}
              value={terms}
              onChange={(e) => setTerms(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="effective">Effective date</Label>
            <Input
              id="effective"
              type="date"
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
            />
            {rentChanged && firstBillDate && (
              <p className="flex items-start gap-2 text-xs text-muted-foreground">
                <Info className="h-4 w-4 shrink-0 mt-0.5" />
                The new rent starts with the bill dated{" "}
                <strong>{firstBillDate}</strong>. There is no proration, and
                bills that already exist are not changed.
              </p>
            )}
          </div>
          <div className="space-y-1">
            <Label htmlFor="reason">Reason for the change (required)</Label>
            <Textarea
              id="reason"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Annual rent review agreed with the tenant"
            />
          </div>

          {checkError && (
            <p className="text-sm text-destructive">{checkError}</p>
          )}
          {warnings.length > 0 && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 space-y-1">
              <p className="flex items-center gap-2 font-medium">
                <AlertTriangle className="h-4 w-4" /> Please check
              </p>
              <ul className="list-disc pl-5 space-y-1">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
              <p className="text-xs">
                You can still submit. The approver will see these warnings.
              </p>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={isSubmitting || !!checkError || reason.trim().length < 5}
          >
            {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Submit for approval
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
