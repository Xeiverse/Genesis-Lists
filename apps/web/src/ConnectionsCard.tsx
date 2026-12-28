import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  List,
  ListItem,
  ListItemText,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import type { AllowedConnectionDto } from "@genesis-lists/shared";
import { api, ApiError } from "./api";

/** Programs that may use this person's lists. Hidden while there are none. */
export function ConnectionsCard({ onEnded }: { onEnded: (message: string) => void }) {
  const [connections, setConnections] = useState<AllowedConnectionDto[]>([]);
  const [ending, setEnding] = useState<AllowedConnectionDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .connections()
      .then((res) => {
        if (!cancelled) setConnections(res.connections);
      })
      .catch(() => {
        if (!cancelled) setError("Failed to load connected apps");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function end(connection: AllowedConnectionDto) {
    setEnding(null);
    setError(null);
    try {
      await api.endConnection(connection.id);
      setConnections((prev) => prev.filter((c) => c.id !== connection.id));
      onEnded(`${connection.name} can no longer use your lists.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to end the connection");
    }
  }

  if (connections.length === 0 && !error) return null;

  return (
    <Paper sx={{ p: 3, mb: 2 }}>
      <Stack spacing={2}>
        <Typography variant="subtitle1" fontWeight={600}>
          Connected apps
        </Typography>
        {error && (
          <Alert severity="error" onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
        <List dense disablePadding>
          {connections.map((c) => (
            <ListItem
              key={c.id}
              disableGutters
              secondaryAction={
                <Button variant="text" onClick={() => setEnding(c)}>
                  End
                </Button>
              }
            >
              <ListItemText
                sx={{ pr: 6 }}
                primary={c.name}
                secondary={[
                  `Since ${new Date(c.createdAt).toLocaleDateString()}`,
                  ...c.keys.map((k) => k.name),
                ].join(" · ")}
              />
            </ListItem>
          ))}
        </List>
      </Stack>

      <Dialog open={ending !== null} onClose={() => setEnding(null)}>
        <DialogTitle>End {ending?.name}?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            It can no longer use your lists, on any of its devices. Your lists stay as they are.
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button variant="text" onClick={() => setEnding(null)}>
            Cancel
          </Button>
          <Button onClick={() => ending && void end(ending)}>End</Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
