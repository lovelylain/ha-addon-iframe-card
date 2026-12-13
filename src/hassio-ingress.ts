import { HomeAssistant } from "./ha-interfaces";

// hassio ingress api
interface HassioAddonDetails {
  ingress_url: string | null;
}

// Home Assistant 2026.12 made the generic `supervisor/api` websocket command
// admin-only (home-assistant/core#188782). Non-admin users have to use the
// dedicated `supervisor/ingress/*` commands (home-assistant/core#184773,
// available since 2026.11). Older versions only know `supervisor/api`, so we
// fall back to it when the dedicated command is unknown.
const isUnknownCommand = (err: any): boolean => err?.code === "unknown_command";

export const fetchHassioAddonInfo = async (
  hass: HomeAssistant,
  slug: string
): Promise<HassioAddonDetails | null> => {
  try {
    return await hass.callWS({ type: "supervisor/ingress/info", slug });
  } catch (err) {
    if (!isUnknownCommand(err)) return null;
  }
  let addon: HassioAddonDetails | null = null;
  try {
    addon = await hass.callWS({
      type: "supervisor/api",
      endpoint: `/addons/${slug}/info`,
      method: "get",
    });
  } catch (err) {}
  return addon;
};

const setIngressCookie = (session: string): string => {
  document.cookie = `ingress_session=${session};path=/api/hassio_ingress/;SameSite=Strict${
    location.protocol === "https:" ? ";Secure" : ""
  }`;
  return session;
};

const createHassioSession = async (hass: HomeAssistant, slug?: string): Promise<string> => {
  if (slug) {
    try {
      const resp: { session: string } = await hass.callWS({
        type: "supervisor/ingress/session",
        slug,
      });
      return setIngressCookie(resp.session);
    } catch (err) {
      if (!isUnknownCommand(err)) throw err;
    }
  }
  const resp: { session: string } = await hass.callWS({
    type: "supervisor/api",
    endpoint: "/ingress/session",
    method: "post",
  });
  return setIngressCookie(resp.session);
};

const validateHassioSession = async (hass: HomeAssistant, session: string) => {
  try {
    await hass.callWS({ type: "supervisor/ingress/validate_session", session });
  } catch (err) {
    if (!isUnknownCommand(err)) throw err;
    await hass.callWS({
      type: "supervisor/api",
      endpoint: "/ingress/validate_session",
      method: "post",
      data: { session },
    });
  }
  setIngressCookie(session);
};

// hassio ingress session manager
declare global {
  interface Window {
    __ingressSession: {
      session: string;
      refCount: number;
      init(hass: HomeAssistant, slug?: string): Promise<boolean>;
      refresh(): Promise<boolean>;
      fini(): void;
    };
  }
}

export let ingressSession = window.__ingressSession;
if (!ingressSession) {
  const resetState = (): {
    session: string;
    refCount: number;
    hass?: HomeAssistant;
    slug?: string;
    timer?: number;
    finiTimer?: number;
  } => ({
    session: "",
    refCount: 0,
  });
  let state = resetState();

  ingressSession = window.__ingressSession = {
    get session(): string {
      return state.session;
    },

    get refCount(): number {
      return state.refCount;
    },

    async init(hass: HomeAssistant, slug?: string): Promise<boolean> {
      if (!hass) return false;
      state.hass = hass;
      // All ingresses share one session; any add-on the user may open will do
      // to create it with the dedicated command.
      if (slug && !state.slug) state.slug = slug;
      if (state.timer === undefined) {
        try {
          state.session = await createHassioSession(hass, state.slug);
        } catch (err) {
          return false;
        }
        if (state.timer === undefined) {
          state.timer = setInterval(async () => {
            const hass = state.hass as HomeAssistant;
            try {
              await validateHassioSession(hass, state.session);
            } catch (err) {
              state.session = await createHassioSession(hass, state.slug);
            }
          }, 60000);
          state.refCount = 0;
        }
      }
      ++state.refCount;
      return true;
    },

    // Check the session right away, and replace it when it is no longer
    // valid, instead of waiting for the next keep-alive.
    async refresh(): Promise<boolean> {
      const hass = state.hass;
      if (state.timer === undefined || !hass) return false;
      try {
        await validateHassioSession(hass, state.session);
      } catch (err) {
        try {
          state.session = await createHassioSession(hass, state.slug);
        } catch (err) {
          return false;
        }
      }
      return true;
    },

    fini() {
      if (state.timer !== undefined) {
        --state.refCount;
        clearTimeout(state.finiTimer);
        state.finiTimer = setTimeout(() => {
          delete state.finiTimer;
          if (state.refCount <= 0 && state.timer !== undefined) {
            clearInterval(state.timer);
            state = resetState();
          }
        }, 60000);
      }
    },
  };
}
