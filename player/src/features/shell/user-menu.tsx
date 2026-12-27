import { Menu } from "@base-ui/react/menu";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, Download, History, Info, LogOut, Settings, SlidersHorizontal, Smartphone, Users } from "lucide-react";
import { type Me, UI_LANGUAGES } from "../../../../src/player/contracts.ts";
import { desktop } from "../../../../web/src/lib/edition.ts";
import { useLanguage, useT } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { languageName } from "../../lib/format.ts";
import { initialOf } from "../auth/session.ts";
import { useLogout } from "../auth/use-logout.ts";
import { downloadsQuery, useCanDownload, useDownloads } from "../downloads/store.ts";
import { audioChoices, useAudioPreference } from "../player/audio-preference.ts";
import { useAboutDialog } from "./about-store.ts";
import { useConfig } from "./config.ts";
import { devicesQuery, useDevicesDialog } from "./devices-dialog.tsx";

export function Avatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "lg-avatar grid size-(--lg-control-h-sm) place-items-center rounded-pill text-lg font-bold",
        className,
      )}
    >
      {initialOf(name)}
    </span>
  );
}

function GroupLabel({ children }: { children: string }) {
  return (
    <Menu.GroupLabel className="px-3 pt-2 pb-1 font-mono text-2xs font-medium tracking-eyebrow text-ink-3 uppercase">
      {children}
    </Menu.GroupLabel>
  );
}

export function UserMenu({ me }: { me: Me }) {
  const tr = useT();
  const { t } = tr;
  const config = useConfig();
  const openAbout = useAboutDialog((s) => s.setOpen);
  const openDevices = useDevicesDialog((s) => s.setOpen);
  // only somebody who uses the app needs to hear of its devices
  const devices = useQuery({ ...devicesQuery, enabled: !desktop });
  const canDownload = useCanDownload();
  const showDownloads = useDownloads((s) => s.showList);
  const downloads = useQuery({ ...downloadsQuery(false), enabled: canDownload });
  const logout = useLogout();
  const override = useLanguage((s) => s.override);
  const setOverride = useLanguage((s) => s.setOverride);
  const audio = useAudioPreference((s) => s.choice);
  const setAudio = useAudioPreference((s) => s.set);
  const role = me.isAdmin ? t("user.admin") : t("user.member");
  const settingsUrl = me.isAdmin ? me.panelUrl : null;

  return (
    <Menu.Root>
      {/* Loge Desktop has one account, which nobody typed in or could leave: only the choices are left of this menu. */}
      {desktop ? (
        <Menu.Trigger aria-label={t("user.options")} className="lg-icon-btn lg-glass">
          <SlidersHorizontal aria-hidden="true" strokeWidth={1.8} />
        </Menu.Trigger>
      ) : (
        <Menu.Trigger aria-label={t("user.account", { name: me.name })} className="cursor-pointer rounded-pill">
          <Avatar name={me.name} />
        </Menu.Trigger>
      )}
      <Menu.Portal>
        {/* Fixed like the bar it hangs from: placed in the page, it would move with every scroll until the next frame, and
            a tap in that moment lands on another line or on none. */}
        <Menu.Positioner positionMethod="fixed" sideOffset={10} align="end" className="z-(--lg-z-overlay) outline-none">
          <Menu.Popup className="lg-menu lg-popover max-h-[min(80vh,640px)] w-[min(320px,92vw)] overflow-y-auto">
            {/* Inside role="menu" only items, groups and separators are allowed; the identity is the group's name. */}
            {!desktop && (
              <>
                <div aria-hidden="true" className="flex items-center gap-3 px-3 pt-2.5 pb-3">
                  <Avatar name={me.name} className="size-11 text-xl" />
                  <div className="min-w-0">
                    <p className="truncate text-lg font-semibold">{me.name}</p>
                    <p className="text-sm text-ink-3">{role}</p>
                  </div>
                </div>
                <Menu.Separator className="mx-1.5 my-1 h-px bg-line" />
              </>
            )}
            <Menu.Group>
              <GroupLabel>{t("user.language")}</GroupLabel>
              <Menu.RadioGroup
                value={override ?? tr.lang}
                onValueChange={(v) => setOverride(v === "de" || v === "en" ? v : null)}
              >
                {UI_LANGUAGES.map((lang) => (
                  <Menu.RadioItem key={lang} value={lang} className="lg-menu-item" closeOnClick={false}>
                    <span className="w-4">
                      <Menu.RadioItemIndicator>
                        <Check aria-hidden="true" className="size-4" />
                      </Menu.RadioItemIndicator>
                    </span>
                    <span lang={lang}>{t(`lang.${lang}`)}</span>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator className="mx-1.5 my-1 h-px bg-line" />
            <Menu.Group>
              <GroupLabel>{t("user.audio")}</GroupLabel>
              <Menu.RadioGroup value={audio ?? ""} onValueChange={(v) => setAudio(v ? String(v) : null)}>
                <Menu.RadioItem value="" className="lg-menu-item" closeOnClick={false}>
                  <span className="w-4">
                    <Menu.RadioItemIndicator>
                      <Check aria-hidden="true" className="size-4" />
                    </Menu.RadioItemIndicator>
                  </span>
                  <span className="min-w-0 truncate">{t(desktop ? "user.audioSettings" : "user.audioHousehold")}</span>
                </Menu.RadioItem>
                {audioChoices(config.language.audio).map((code) => (
                  <Menu.RadioItem key={code} value={code} className="lg-menu-item" closeOnClick={false}>
                    <span className="w-4">
                      <Menu.RadioItemIndicator>
                        <Check aria-hidden="true" className="size-4" />
                      </Menu.RadioItemIndicator>
                    </span>
                    <span className="min-w-0 truncate">
                      {code === "original" ? t("user.audioOriginal") : languageName(code, tr.lang)}
                    </span>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator className="mx-1.5 my-1 h-px bg-line" />
            <Menu.Group aria-label={desktop ? t("user.options") : `${me.name}, ${role}`}>
              {settingsUrl && (
                <Menu.LinkItem className="lg-menu-item" href={settingsUrl} target="_blank" rel="noopener noreferrer">
                  <Settings aria-hidden="true" strokeWidth={1.8} />
                  {t("user.settings")}
                </Menu.LinkItem>
              )}
              {config.history && (
                <Menu.LinkItem className="lg-menu-item" closeOnClick render={<Link to="/history" />}>
                  <History aria-hidden="true" strokeWidth={1.8} />
                  {t("history.title")}
                </Menu.LinkItem>
              )}
              {canDownload && !!downloads.data?.downloads.length && (
                <Menu.Item className="lg-menu-item" onClick={() => showDownloads(true)}>
                  <Download aria-hidden="true" strokeWidth={1.8} />
                  {t("download.list")}
                </Menu.Item>
              )}
              {!!devices.data?.devices.length && (
                <Menu.Item className="lg-menu-item" onClick={() => openDevices(true)}>
                  <Smartphone aria-hidden="true" strokeWidth={1.8} />
                  {t("user.devices")}
                </Menu.Item>
              )}
              <Menu.Item className="lg-menu-item" onClick={() => openAbout(true)}>
                <Info aria-hidden="true" strokeWidth={1.8} />
                {t("user.about")}
              </Menu.Item>
              {!desktop && (
                <Menu.Item className="lg-menu-item" disabled={logout.isPending} onClick={() => logout.mutate()}>
                  {me.profiles ? (
                    <Users aria-hidden="true" strokeWidth={1.8} />
                  ) : (
                    <LogOut aria-hidden="true" strokeWidth={1.8} />
                  )}
                  {logout.isPending ? t("user.signingOut") : t(me.profiles ? "user.switchProfile" : "user.signOut")}
                </Menu.Item>
              )}
            </Menu.Group>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
