import { useMemo, useState } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import {
  Alert,
  Button,
  CircularProgress,
  Container,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import { allowConnectionSchema } from "@genesis-lists/shared";
import { api, ApiError } from "../api";
import { AppMark } from "../AppMark";
import { keepAsked } from "../asked";
import { useAuth } from "../auth";

/** Asks whether a program may use this person's lists. */
export function ConnectPage() {
  const { user, loading } = useAuth();
  const [params] = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const state = params.get("state") ?? "";
  const asked = useMemo(() => {
    const parsed = allowConnectionSchema.safeParse({
      name: params.get("name"),
      redirectUri: params.get("redirect_uri"),
      codeChallenge: params.get("code_challenge"),
    });
    const isWhole =
      parsed.success &&
      params.get("code_challenge_method") === "S256" &&
      state !== "" &&
      state.length <= 512;
    return isWhole ? parsed.data : null;
  }, [params, state]);

  if (loading) {
    return (
      <Stack alignItems="center" justifyContent="center" minHeight="100dvh">
        <CircularProgress />
      </Stack>
    );
  }
  // An older browser may ignore the header that forbids this.
  const isFramed = window.top !== window.self;
  if (!asked || isFramed) {
    return (
      <Question title="This doesn’t work">
        <Alert severity="error">
          The link that brought you here isn’t complete, or it leads outside your home.
          Start again from the app that sent you.
        </Alert>
      </Question>
    );
  }
  if (!user) {
    keepAsked(`?${params.toString()}`);
    return <Navigate to="/login" replace />;
  }

  function goBack(answer: Record<string, string>) {
    const back = new URL(asked!.redirectUri);
    for (const [key, value] of Object.entries({ ...answer, state })) {
      back.searchParams.set(key, value);
    }
    window.location.replace(back.href);
  }

  async function allow() {
    setError(null);
    setBusy(true);
    try {
      const { code } = await api.allowConnection(asked!);
      goBack({ code });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "That didn’t work. Try again.");
      setBusy(false);
    }
  }

  return (
    <Question title={`Let ${asked.name} use your lists?`}>
      <Typography variant="body1">
        {asked.name} can read all your lists, and the ones that others share with you. It can
        add, change and remove what is on them, and make new lists.
      </Typography>
      <Typography variant="body1">
        If it is a voice assistant, everyone in the room can hear and change them too.
      </Typography>
      <Typography variant="body2" color="text.secondary">
        It can’t delete or share a list, and it can’t change your account. You can end this at
        any time in Settings.
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Signed in as <strong>{user.email}</strong>. This goes to the computer{" "}
        <strong>{new URL(asked.redirectUri).hostname}</strong> in your home.
      </Typography>
      {error && <Alert severity="error">{error}</Alert>}
      <Button onClick={() => void allow()} disabled={busy} fullWidth>
        Allow
      </Button>
      <Button
        variant="text"
        onClick={() => goBack({ error: "access_denied" })}
        disabled={busy}
        fullWidth
      >
        Don’t allow
      </Button>
    </Question>
  );
}

function Question({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Container maxWidth="xs" sx={{ py: 8 }}>
      <Paper
        elevation={0}
        sx={{ p: 3, bgcolor: "background.paper", border: 1, borderColor: "divider" }}
      >
        <Stack spacing={2}>
          <Stack spacing={1} sx={{ alignItems: "center" }}>
            <AppMark size={56} />
            <Typography variant="subtitle1" component="p">
              Genesis Lists
            </Typography>
          </Stack>
          <Typography variant="h5" component="h1" sx={{ overflowWrap: "anywhere" }}>
            {title}
          </Typography>
          {children}
        </Stack>
      </Paper>
    </Container>
  );
}
