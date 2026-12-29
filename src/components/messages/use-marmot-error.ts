import { useTranslation } from "react-i18next";
import { marmotErrorCode } from "@/core/marmot/errors";
import { namespaces } from "@/i18n";

export function useMarmotError() {
  const { t } = useTranslation(namespaces);
  return (error: unknown) => {
    const code = marmotErrorCode(error);
    if (code === "AccountClosed") return t("messages:marmot.accountError");
    if (code === "BlockListUnavailable")
      return t("security:blockedUnavailable");
    if (code === "GroupCommitPending")
      return t("messages:marmot.pendingCommit");
    if (code === "PeerPqKeyUnconfirmed") return t("devices:peerKeyUnconfirmed");
    if (code === "ObsoleteKeyPackage")
      return t("messages:marmot.invites.obsolete_key_package");
    if (code === "IncompatibleKeyPackage")
      return t("messages:marmot.invites.incompatible_key_package");
    if (code === "InvalidKeyPackageEvent")
      return t("messages:marmot.invites.invalid_key_package");
    if (code === "EventTooLarge") return t("messages:marmot.eventTooLarge");
    if (code === "RatchetTreeBlobUploadFailed")
      return t("messages:marmot.invites.blob_upload_failed");
    if (code === "AccountDevicesActivationRefused")
      return t("devices:activationRefused");
    if (code === "DisbandingUnsupportedMembers")
      return t("messages:marmot.disbandingBlocked");
    if (code === "GroupDisbanding") return t("messages:marmot.disbanding");
    if (code === "LeaveAlreadyRequested")
      return t("messages:marmot.leavePending");
    if (code === "NoUsableRelay" || code === "Publish")
      return t("messages:marmot.relayError");
    if (code === "IdentityMismatch" || code === "SecretNotFound")
      return t("messages:marmot.identityMismatch");
    if (code === "GroupRemoved" || code === "AccountSignedOut")
      return t("messages:marmot.noLongerMember");
    if (code === "GroupInviteNotPending")
      return t("messages:marmot.inviteGone");
    if (code === "MissingMemberInboxRoute")
      return t("messages:marmot.missingInboxRoute");
    if (code === "DirectoryLookupIncomplete")
      return t("messages:marmot.temporarilyUnavailable");
    if (code === "MediaNotConfigured")
      return t("messages:marmot.mediaUnavailableForChat");
    if (
      code === "MediaAttachmentRejected" ||
      code === "MediaUnfetchable" ||
      code === "MediaUnavailable"
    )
      return t("messages:marmot.mediaReferenceUnavailable");
    if (code.includes("KeyPackage")) return t("messages:marmot.missingPackage");
    return t("messages:marmot.operationError");
  };
}
