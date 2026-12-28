import { useEffect, useState } from "react";
import { Navigate, Outlet } from "react-router-dom";
import { CircularProgress, Stack } from "@mui/material";
import { useAuth } from "./auth";
import { takeAsked } from "./asked";

export function RequireAuth() {
  const { user, loading } = useAuth();
  // Every way of signing in ends at a page behind this one.
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => {
    const page = user ? takeAsked() : null;
    if (page) setAsked(page);
  }, [user]);
  if (loading) {
    return (
      <Stack alignItems="center" justifyContent="center" minHeight="100dvh">
        <CircularProgress />
      </Stack>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  if (asked) return <Navigate to={asked} replace />;
  return <Outlet />;
}
