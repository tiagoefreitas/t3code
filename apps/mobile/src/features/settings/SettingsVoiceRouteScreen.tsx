import {
  liveVoiceEnabledAtom,
  liveVoiceSourceAtom,
  pinnedVoiceEnvironment,
} from "../voice-mode/macVoiceAvailability";
import {
  completeDirectCodexLogin,
  directCodexDictationAtom,
  directCodexTokensAtom,
  directOpenAiApiKeyAtom,
  saveDirectOpenAiApiKey,
  signOutDirectCodex,
  startDirectCodexLogin,
} from "../voice-mode/directCodexAuth";
import type { DirectCodexDeviceAuth } from "@t3tools/client-runtime/voice-mode";
import * as Clipboard from "expo-clipboard";
import * as WebBrowser from "expo-web-browser";
import { ReadAloudSection } from "./ReadAloudSection";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform, TextInput, useWindowDimensions, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { m } from "../../i18n/messages";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import {
  isMicrophoneDevice,
  type MicrophoneEntry,
  type MicrophoneKind,
  microphoneEntryKey,
} from "../../lib/microphonePriority";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  chooseDirectCodexDictation,
  chooseVoiceDestination,
  cloudVoiceConnectionAtom,
  codexVoiceConnectionAtom,
  voiceConnectionAtom,
  voiceGrantAtom,
  hasEnvironmentVoiceCapture,
} from "../voice-input/voiceDestination";
import { EnvironmentVoiceStatus, LocalModelChoice, VoiceStatusRow } from "./VoiceModelSection";
import { CloudVoiceChoice, CloudVoiceSheet, CloudVoiceStatus } from "./CloudVoiceSection";
import type { VoiceGrant } from "../voice-input/voiceGrantStorage";
import type { EnvironmentId } from "@t3tools/contracts";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  deviceMicrophoneOrder,
  localVoiceTranscriberAtom,
} from "../voice-input/VoiceInputProvider";

type MicrophonePermission = "checking" | "granted" | "ask" | "denied";

function toMicrophonePermission(response: {
  readonly granted: boolean;
  readonly canAskAgain: boolean;
}): MicrophonePermission {
  return response.granted ? "granted" : response.canAskAgain ? "ask" : "denied";
}

const readMicrophonePermission = () =>
  getRecordingPermissionsAsync().then(toMicrophonePermission, (): MicrophonePermission => "ask");

const microphonePermissionAtom = makePermissionStatusAtom<MicrophonePermission>({
  label: "mobile:microphone-permission",
  initial: "checking",
  read: readMicrophonePermission,
});

function useMicrophonePermission() {
  const permission = useAtomValue(microphonePermissionAtom);
  const setPermission = useAtomSet(microphonePermissionAtom);
  const request = () =>
    void requestRecordingPermissionsAsync()
      .then(toMicrophonePermission, readMicrophonePermission)
      .then(setPermission);
  return { permission, request };
}

const KINDS: Record<
  MicrophoneKind,
  {
    readonly label: string | Msg;
    readonly row: string;
    readonly rowDescription: string;
    readonly icon: AppSymbolName;
  }
> = {
  wired: {
    label: msg({ context: "microphone connection type" })`Wired`,
    row: msg("Other wired"),
    rowDescription: msg("Headsets and USB microphones not listed here"),
    icon: "cable.connector",
  },
  bluetooth: {
    label: msg("Bluetooth"),
    row: msg("Other Bluetooth"),
    rowDescription:
      Platform.OS === "android"
        ? msg("Earbuds, headsets, and cars, including Android Auto, not listed here")
        : msg("AirPods, headsets, and cars not listed here"),
    icon: "headphones",
  },
  builtIn: {
    label: msg({ context: "microphone connection type" })`Built-in`,
    row: msg("Built-in microphone"),
    rowDescription: msg("The microphone on this device"),
    icon: "iphone",
  },
  carPlay: {
    label: "CarPlay",
    row: "CarPlay",
    rowDescription: msg("The car’s microphone"),
    icon: "car",
  },
};

const UNAVAILABLE_EXPLANATION =
  Platform.OS === "android"
    ? msg(
        "Dictation on this device needs Android 12 or later and Google speech services that support your language. Your keyboard’s voice typing is separate.",
      )
    : msg(
        "Dictation on this device needs iOS 26 or later, a supported device, and a supported language. Your keyboard’s dictation is separate.",
      );

function saveDestination(id: EnvironmentId | null) {
  try {
    chooseVoiceDestination(id);
  } catch {
    Dialog.alert(
      m(msg("Could not save transcription choice")),
      m(
        msg(
          "Dictation on an environment is off for this session. Save again before closing the app, or your previous choice may return when it restarts.",
        ),
      ),
    );
  }
}

function EnvironmentChoice({
  environment,
  selected,
  onCloudOnly,
}: {
  environment: EnvironmentPresentation;
  selected: boolean;
  /** Called instead of a local grant when the environment only offers cloud transcription. */
  onCloudOnly: () => void;
}) {
  const gt = useGT();
  const local = useAtomValue(voiceConnectionAtom(environment.environmentId)) !== null;
  const cloud = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  const codex = useAtomValue(codexVoiceConnectionAtom(environment.environmentId)) !== null;
  const usable = local || cloud || codex;
  return (
    <ListChoiceRow
      label={environment.label}
      selected={selected}
      disabled={!usable}
      description={
        environment.connection.phase !== "connected"
          ? gt`Not connected`
          : !usable
            ? gt`Transcription unavailable`
            : (environment.displayUrl ?? gt`Send finished recordings to this environment.`)
      }
      separated
      onPress={() => {
        if (selected) return;
        if (!local) return onCloudOnly();
        Dialog.confirm({
          title: gt`Send microphone audio to ${{ environment: environment.label }}?`,
          message: gt`Finished recordings will be sent to ${{ destination: environment.displayUrl ?? environment.label }} for transcription. You can switch back to This device at any time.`,
          confirmText: gt`Use environment`,
          onConfirm: () => saveDestination(environment.environmentId),
        });
      }}
    />
  );
}

/** Where the chosen environment's models and cloud provider are managed. */
function EnvironmentMethodSections({
  environment,
  grant,
}: {
  environment: EnvironmentPresentation;
  grant: VoiceGrant | null;
}) {
  const gt = useGT();
  const [cloudOpen, setCloudOpen] = useState(false);
  const id = environment.environmentId;
  const destination = grant?.destination.environmentId === id ? grant.destination : null;
  const codex = useAtomValue(codexVoiceConnectionAtom(id));
  const cloudCapable =
    codex !== null ||
    environment.serverConfig?.environment.capabilities.cloudVoiceTranscription === true ||
    destination?.kind === "cloud";
  return (
    <>
      <SettingsSection title={gt`Models`}>
        <LocalModelChoice
          environmentId={id}
          label={environment.label}
          selected={destination?.kind === "environment"}
          // The user already agreed to send audio to this environment.
          onSelect={() => saveDestination(id)}
        />
      </SettingsSection>
      {cloudCapable ? (
        <SettingsSection title={gt`Cloud provider`}>
          <CloudVoiceChoice
            environment={environment}
            active={destination?.kind === "cloud" ? destination : null}
            onOpen={() => setCloudOpen(true)}
          />
          {cloudOpen && (
            <CloudVoiceSheet
              environment={environment}
              active={destination?.kind === "cloud" ? destination : null}
              onClose={() => setCloudOpen(false)}
            />
          )}
        </SettingsSection>
      ) : null}
    </>
  );
}

function useGrantEnvironment() {
  const grant = useAtomValue(voiceGrantAtom);
  const { environments, isReady } = useEnvironments();
  const grantEnvironment = grant
    ? environments.find(
        (environment) => environment.environmentId === grant.destination.environmentId,
      )
    : undefined;
  return { grant, environments, isReady, grantEnvironment };
}

function maskAccountId(accountId: string): string {
  return accountId.length > 8 ? `…${accountId.slice(-6)}` : accountId;
}

function DirectCodexAccountSection({ onSignedIn }: { onSignedIn?: () => void }) {
  const gt = useGT();
  const tokens = useAtomValue(directCodexTokensAtom);
  const [deviceAuth, setDeviceAuth] = useState<DirectCodexDeviceAuth | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts any in-flight Codex device-auth poll when this screen unmounts.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const cancelSignIn = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setDeviceAuth(null);
    setBusy(false);
  };

  const openVerification = async (auth: DirectCodexDeviceAuth) => {
    try {
      await Clipboard.setStringAsync(auth.userCode);
    } catch {}
    try {
      await WebBrowser.openBrowserAsync(auth.verificationUri);
    } catch {
      void Linking.openURL(auth.verificationUri);
    }
  };

  const beginSignIn = async () => {
    if (busy) return;
    setError(null);
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const auth = await startDirectCodexLogin(controller.signal);
      if (controller.signal.aborted) return;
      setDeviceAuth(auth);
      void openVerification(auth);
      await completeDirectCodexLogin(auth, controller.signal);
      if (controller.signal.aborted) return;
      setDeviceAuth(null);
      setBusy(false);
      abortRef.current = null;
      onSignedIn?.();
    } catch (cause) {
      if (controller.signal.aborted) return;
      setDeviceAuth(null);
      setBusy(false);
      abortRef.current = null;
      setError(cause instanceof Error ? cause.message : gt`Could not complete Codex sign-in.`);
    }
  };

  return (
    <SettingsSection
      title={gt`Codex account (this device)`}
      footer={
        error ??
        (tokens
          ? gt`Used directly from this device for Codex dictation and Live Voice when Direct is chosen or paired environments are offline.`
          : gt`Sign in once with ChatGPT on this device to use Codex dictation and Live Voice directly, without needing a Mac or online server helper.`)
      }
    >
      {tokens ? (
        <>
          <VoiceStatusRow
            label={gt`ChatGPT / Codex`}
            description={gt`Signed in · Account ${{ id: maskAccountId(tokens.accountId) }}`}
          />
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              tone="danger"
              label={gt`Sign out of Codex on this device`}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Sign out of Codex on this device?`,
                  message: gt`Direct Codex dictation and direct Live Voice will stop until you sign in again.`,
                  confirmText: gt`Sign out`,
                  destructive: true,
                  onConfirm: () => void signOutDirectCodex(),
                })
              }
            />
          </View>
        </>
      ) : deviceAuth ? (
        <>
          <VoiceStatusRow
            label={gt`Enter code: ${{ code: deviceAuth.userCode }}`}
            description={gt`Copied to clipboard. Waiting for sign-in approval in your browser…`}
          />
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              icon="safari"
              label={gt`Copy code & open OpenAI sign-in`}
              onPress={() => void openVerification(deviceAuth)}
            />
          </View>
          <View className="border-t border-border-subtle">
            <SettingsActionRow tone="danger" label={gt`Cancel sign-in`} onPress={cancelSignIn} />
          </View>
        </>
      ) : (
        <SettingsActionRow
          icon="person.crop.circle"
          label={busy ? gt`Starting ChatGPT sign-in…` : gt`Sign in with ChatGPT`}
          loading={busy}
          disabled={busy}
          onPress={() => void beginSignIn()}
        />
      )}
    </SettingsSection>
  );
}

function DirectOpenAiApiKeySection() {
  const gt = useGT();
  const storedKey = useAtomValue(directOpenAiApiKeyAtom);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);

  const maskKey = (key: string) =>
    key.length > 10 ? `${key.slice(0, 7)}…${key.slice(-4)}` : "••••••";

  const save = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    await saveDirectOpenAiApiKey(trimmed);
    setDraft("");
    setEditing(false);
  };

  return (
    <SettingsSection
      title={gt`OpenAI API key (Live Voice credits)`}
      footer={gt`Uses OpenAI Realtime API credits first for Live Voice, and automatically switches to your ChatGPT subscription when credits run out. Stored only in this device's keychain.`}
    >
      {storedKey && !editing ? (
        <>
          <VoiceStatusRow
            label={gt`OpenAI Realtime API`}
            description={gt`Configured · ${{ key: maskKey(storedKey) }} (API credits first)`}
          />
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              icon="key"
              label={gt`Replace API key`}
              onPress={() => {
                setDraft("");
                setEditing(true);
              }}
            />
          </View>
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              tone="danger"
              label={gt`Remove API key`}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Remove OpenAI API key?`,
                  message: gt`Direct Live Voice will use your ChatGPT subscription directly.`,
                  confirmText: gt`Remove`,
                  destructive: true,
                  onConfirm: () => void saveDirectOpenAiApiKey(null),
                })
              }
            />
          </View>
        </>
      ) : editing ? (
        <>
          <View className="px-4 py-3">
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="sk-proj-..."
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              className="text-foreground text-[15px] py-2"
            />
          </View>
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              icon="checkmark.circle"
              label={gt`Save API key`}
              disabled={!draft.trim()}
              onPress={() => void save()}
            />
          </View>
          <View className="border-t border-border-subtle">
            <SettingsActionRow
              tone="danger"
              label={gt`Cancel`}
              onPress={() => {
                setDraft("");
                setEditing(false);
              }}
            />
          </View>
        </>
      ) : (
        <SettingsActionRow
          icon="key"
          label={gt`Add OpenAI API key`}
          onPress={() => {
            setDraft("");
            setEditing(true);
          }}
        />
      )}
    </SettingsSection>
  );
}

export function SettingsVoiceRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const transcriber = useAtomValue(localVoiceTranscriberAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const { grant, environments, isReady, grantEnvironment } = useGrantEnvironment();
  const directCodexTokens = useAtomValue(directCodexTokensAtom);
  const directOpenAiApiKey = useAtomValue(directOpenAiApiKeyAtom);
  const directLiveVoiceReady = Boolean(directCodexTokens || directOpenAiApiKey);
  const directCodexDictation = useAtomValue(directCodexDictationAtom);
  const liveVoiceEnabled = useAtomValue(liveVoiceEnabledAtom);
  const liveVoiceSource = useAtomValue(liveVoiceSourceAtom);
  // Opening the provider picker never grants consent to send audio. Offer an online
  // paired environment when no direct-device dictation mode is selected.
  const providerEnvironment = directCodexDictation
    ? undefined
    : (grantEnvironment ??
      (!grant || (isReady && !grantEnvironment)
        ? (environments.find(
            (environment) => environment.environmentId === pinnedVoiceEnvironment,
          ) ??
          environments.find((environment) => environment.connection.phase === "connected") ??
          (environments.length === 1 ? environments[0] : undefined))
        : undefined));
  // An environment whose cloud sheet is open; it may not hold the grant yet.
  const [cloudSheet, setCloudSheet] = useState<EnvironmentId | null>(null);
  // The provider sheet belongs to this exact paired environment.
  const sheetEnvironment = environments.find(
    (environment) =>
      environment.environmentId === cloudSheet && environment.connection.phase === "connected",
  );
  const insets = useSafeAreaInsets();
  const { permission, request: requestPermission } = useMicrophonePermission();
  const destination = directCodexDictation ? undefined : grant?.destination;
  const dictationStatus = directCodexDictation ? (
    <VoiceStatusRow
      label={gt`Codex subscription (Direct)`}
      description={
        directCodexTokens
          ? gt`Audio is sent directly from this device to OpenAI using your ChatGPT subscription.`
          : gt`Sign in with ChatGPT below to enable direct Codex dictation.`
      }
    />
  ) : !destination ? (
    <VoiceStatusRow
      label={gt`On-device transcription`}
      description={
        transcriber === "checking"
          ? gt`Checking…`
          : transcriber === null
            ? gt`Not available on this device`
            : gt`Ready`
      }
    />
  ) : !hasEnvironmentVoiceCapture || !grantEnvironment ? null : destination.kind === "cloud" ? (
    <CloudVoiceStatus environment={grantEnvironment} active={destination} />
  ) : (
    <EnvironmentVoiceStatus
      key={grantEnvironment.environmentId}
      environmentId={grantEnvironment.environmentId}
      label={grantEnvironment.label}
    />
  );

  const prefsReady = AsyncResult.isSuccess(preferences) && !preferences.waiting;

  return (
    <SettingsScreen title={gt`Voice`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {/* ── Dictation (Voice-to-Text) ── */}
        <SettingsSection title={gt`Dictation`}>
          <SettingsSwitchRow
            label={gt`Enable dictation`}
            value={
              !AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled !== false
            }
            disabled={!prefsReady}
            onValueChange={(dictationEnabled) => void savePreferences({ dictationEnabled })}
          />
        </SettingsSection>
        <SettingsSection title={gt`Transcribe on`}>
          <ListChoiceRow
            label={gt`This device`}
            description={gt`Audio stays on this device and is transcribed here.`}
            selected={!directCodexDictation && !grant}
            onPress={() => {
              setCloudSheet(null);
              saveDestination(null);
            }}
          />
          {hasEnvironmentVoiceCapture ? (
            <ListChoiceRow
              label={gt`Codex subscription (Direct)`}
              description={
                directCodexTokens
                  ? gt`Transcribes directly from this device via OpenAI. Works even when environments are offline.`
                  : gt`Sign in with ChatGPT below to transcribe directly from this device.`
              }
              separated
              selected={directCodexDictation}
              disabled={!directCodexTokens}
              onPress={() => {
                if (directCodexDictation) return;
                setCloudSheet(null);
                try {
                  chooseDirectCodexDictation();
                } catch {
                  Dialog.alert(
                    gt`Could not save transcription choice`,
                    gt`Check device storage and try again.`,
                  );
                }
              }}
            />
          ) : null}
          {hasEnvironmentVoiceCapture &&
            environments.map((environment) => (
              <EnvironmentChoice
                key={environment.environmentId}
                environment={environment}
                selected={
                  !directCodexDictation &&
                  grant?.destination.environmentId === environment.environmentId
                }
                onCloudOnly={() => setCloudSheet(environment.environmentId)}
              />
            ))}
          {!directCodexDictation && isReady && grant && !grantEnvironment ? (
            <ListChoiceRow
              label={gt`Previously selected environment`}
              description={gt`No longer paired · Tap to reset to This device`}
              separated
              selected
              onPress={() => {
                setCloudSheet(null);
                saveDestination(null);
              }}
            />
          ) : null}
        </SettingsSection>
        {hasEnvironmentVoiceCapture && providerEnvironment && (
          <SettingsSection>
            <CloudVoiceChoice
              environment={providerEnvironment}
              active={destination?.kind === "cloud" ? destination : null}
              onOpen={() => setCloudSheet(providerEnvironment.environmentId)}
            />
          </SettingsSection>
        )}
        {dictationStatus ? (
          <SettingsSection
            footer={
              !directCodexDictation && !grant && transcriber === null
                ? m(UNAVAILABLE_EXPLANATION)
                : undefined
            }
          >
            {dictationStatus}
          </SettingsSection>
        ) : null}

        {/* ── Live Voice (Real-time Conversation) — independent from Dictation ── */}
        <SettingsSection title={gt`Live Voice`}>
          <SettingsSwitchRow
            label={gt`Enable Live Voice`}
            value={liveVoiceEnabled}
            disabled={!prefsReady}
            onValueChange={(next) => void savePreferences({ liveVoiceEnabled: next })}
          />
        </SettingsSection>
        {liveVoiceEnabled ? (
          <SettingsSection
            title={gt`Live Voice source`}
            footer={gt`Live Voice settings are independent from Dictation. Works with threads on any connected environment (Codex, Antigravity, Pi, or Claude).`}
          >
            <ListChoiceRow
              label={gt`Automatic`}
              description={
                directLiveVoiceReady
                  ? gt`Uses any online environment, and falls back to Direct on this device when offline.`
                  : gt`Uses any online environment that supports Live Voice.`
              }
              selected={liveVoiceSource === "auto"}
              disabled={!prefsReady}
              onPress={() => void savePreferences({ liveVoiceSource: "auto" })}
            />
            <ListChoiceRow
              label={gt`Direct (this device)`}
              description={
                directOpenAiApiKey && directCodexTokens
                  ? gt`Uses OpenAI API credits first, then falls back to your ChatGPT subscription.`
                  : directOpenAiApiKey
                    ? gt`Connects directly via your OpenAI API key on this device.`
                    : directCodexTokens
                      ? gt`Connects directly to Codex Live Voice from this device without a Mac or server helper.`
                      : gt`Add an OpenAI API key or sign in with ChatGPT below to use Direct Live Voice.`
              }
              separated
              selected={liveVoiceSource === "direct"}
              disabled={!prefsReady || !directLiveVoiceReady}
              onPress={() => void savePreferences({ liveVoiceSource: "direct" })}
            />
            {environments.map((environment) => (
              <ListChoiceRow
                key={`live:${environment.environmentId}`}
                label={environment.label}
                description={
                  environment.connection.phase === "connected"
                    ? gt`Connected · Uses this environment for Live Voice.`
                    : directLiveVoiceReady
                      ? gt`Offline · Falls back to Direct on this device.`
                      : gt`Not connected`
                }
                separated
                selected={liveVoiceSource === environment.environmentId}
                disabled={!prefsReady}
                onPress={() => void savePreferences({ liveVoiceSource: environment.environmentId })}
              />
            ))}
          </SettingsSection>
        ) : null}

        <DirectCodexAccountSection />
        <DirectOpenAiApiKeySection />

        {sheetEnvironment ? (
          <CloudVoiceSheet
            environment={sheetEnvironment}
            active={
              destination?.kind === "cloud" &&
              destination.environmentId === sheetEnvironment.environmentId
                ? destination
                : null
            }
            onClose={() => setCloudSheet(null)}
          />
        ) : null}
        {permission === "ask" || permission === "denied" ? (
          <SettingsSection
            title={gt`Microphone access`}
            footer={
              permission === "ask"
                ? gt`Allow microphone access to record and to see your microphones.`
                : gt`Turn on microphone access for ${{ product: "T3 Code" }} in Settings to use voice input.`
            }
          >
            <SettingsActionRow
              icon="mic"
              label={permission === "ask" ? gt`Allow microphone access` : gt`Open Settings`}
              onPress={permission === "ask" ? requestPermission : () => void Linking.openSettings()}
            />
          </SettingsSection>
        ) : null}
        <SettingsSection>
          <ListRow
            icon="slider.horizontal.3"
            label={gt`Advanced`}
            description={gt`Models, cloud providers, microphones, and read aloud`}
            onPress={() => navigation.navigate("SettingsVoiceAdvanced")}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsVoiceAdvancedRouteScreen() {
  const gt = useGT();
  const { grant, environments, grantEnvironment } = useGrantEnvironment();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const entries = deviceMicrophoneOrder(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value.microphones : undefined,
  );
  const [drag, setDrag] = useState<{ readonly key: string; readonly translation: number } | null>(
    null,
  );
  const [rowHeight, setRowHeight] = useState(0);
  // Each drop remounts the rows so the new order and the cleared offsets land in one frame.
  const [drops, setDrops] = useState(0);

  // Transforms apply to the stored order, so a device recorded meanwhile is kept.
  const move = (key: string, steps: number) => {
    void savePreferences({
      transform: (current) => {
        const next = [...deviceMicrophoneOrder(current.microphones)];
        const from = next.findIndex((entry) => microphoneEntryKey(entry) === key);
        const to = Math.min(next.length - 1, Math.max(0, from + steps));
        if (from === -1 || from === to) return {};
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved!);
        return { microphones: next };
      },
    });
  };
  const forget = (key: string) => {
    void savePreferences({
      transform: (current) => ({
        microphones: deviceMicrophoneOrder(current.microphones).filter(
          (entry) => microphoneEntryKey(entry) !== key,
        ),
      }),
    });
  };
  const dropSteps = (from: number, translation: number) =>
    rowHeight === 0
      ? 0
      : Math.min(entries.length - 1, Math.max(0, from + Math.round(translation / rowHeight))) -
        from;

  const dragFrom =
    drag === null ? -1 : entries.findIndex((entry) => microphoneEntryKey(entry) === drag.key);
  const dragTo = drag === null ? -1 : dragFrom + dropSteps(dragFrom, drag.translation);

  return (
    <SettingsScreen title={gt`Advanced`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasEnvironmentVoiceCapture ? null : grantEnvironment ? (
          <EnvironmentMethodSections environment={grantEnvironment} grant={grant} />
        ) : environments.length > 0 ? (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Choose an environment under Transcribe on to manage its models and cloud provider.`}
          </Text>
        ) : null}
        <SettingsSection
          title={gt`Microphones`}
          footer={
            Platform.OS === "android"
              ? gt`Voice input uses the first connected microphone in this list. A wired or Bluetooth microphone is added by name the first time you dictate with it connected; until then it falls under Other. Swipe left on a named microphone to forget it. Android may still use a different microphone if the preferred one can’t be routed.`
              : gt`Voice input uses the first connected microphone in this list. A wired or Bluetooth microphone is added by name the first time you dictate with it connected; until then it falls under Other. Swipe left on a named microphone to forget it.`
          }
        >
          {entries.map((entry, index) => {
            const key = microphoneEntryKey(entry);
            const shift =
              dragFrom === -1 || index === dragFrom
                ? 0
                : dragFrom < dragTo && index > dragFrom && index <= dragTo
                  ? -rowHeight
                  : dragFrom > dragTo && index < dragFrom && index >= dragTo
                    ? rowHeight
                    : 0;
            return (
              <MicrophoneRow
                key={`${key}:${drops}`}
                entry={entry}
                position={index + 1}
                count={entries.length}
                reorderable={ready}
                offset={index === dragFrom ? (drag?.translation ?? 0) : shift}
                lifted={index === dragFrom}
                onHeight={setRowHeight}
                onDragStart={() => setDrag({ key, translation: 0 })}
                onDragMove={(translation) => setDrag({ key, translation })}
                onDragEnd={(translation, cancelled) => {
                  setDrag(null);
                  setDrops((count) => count + 1);
                  if (!cancelled) move(key, dropSteps(index, translation));
                }}
                onStep={(direction) => move(key, direction === "up" ? -1 : 1)}
                onForget={isMicrophoneDevice(entry) ? () => forget(key) : undefined}
              />
            );
          })}
        </SettingsSection>
        <ReadAloudSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function MicrophoneRow(props: {
  readonly entry: MicrophoneEntry;
  readonly position: number;
  readonly count: number;
  readonly reorderable: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translation: number) => void;
  readonly onDragEnd: (translation: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
  readonly onForget: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { lifted, offset, entry, onForget } = props;
  const kind = KINDS[entry.kind];
  const title = isMicrophoneDevice(entry) ? entry.name : m(kind.row);
  const { width: windowWidth } = useWindowDimensions();
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));
  const row = (
    // Opaque so the swipe actions stay hidden until the row slides over them.
    <View className="flex-row items-center bg-grouped-card">
      <View
        accessible
        accessibilityLabel={gt`${{ title }}, ${{ kind: m(kind.label) }}, ${{ position: props.position }} of ${{ count: props.count }}`}
        accessibilityActions={
          onForget
            ? [{ name: "forget", label: gt({ context: "verb, forget a microphone" })`Forget` }]
            : undefined
        }
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === "forget") onForget?.();
        }}
        className="min-w-0 flex-1"
      >
        <ListRowLayout
          icon={kind.icon}
          label={title}
          description={isMicrophoneDevice(entry) ? m(kind.label) : m(kind.rowDescription)}
        />
      </View>
      {props.reorderable ? (
        <SettingsDragHandle
          title={title}
          canMoveUp={props.position > 1}
          canMoveDown={props.position < props.count}
          onStart={props.onDragStart}
          onMove={props.onDragMove}
          onEnd={props.onDragEnd}
          onStep={props.onStep}
        />
      ) : null}
    </View>
  );
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn(
        props.position > 1 && !lifted && "border-t border-border-subtle",
        lifted && "bg-grouped-card shadow-md",
      )}
    >
      {onForget ? (
        <ThreadSwipeable
          backgroundColor="transparent"
          fullSwipeAction="primary"
          fullSwipeWidth={windowWidth - 40}
          onDelete={onForget}
          primaryAction={{
            accessibilityLabel: gt`Forget ${{ title }}`,
            destructive: true,
            icon: "trash",
            label: gt({ context: "verb, forget a microphone" })`Forget`,
            onPress: onForget,
          }}
          secondaryAction={null}
          threadKey={`microphone:${microphoneEntryKey(entry)}`}
          threadTitle={title}
        >
          {() => row}
        </ThreadSwipeable>
      ) : (
        row
      )}
    </Reanimated.View>
  );
}
