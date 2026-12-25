// A television's remote control. Pure: tests run it under Node.

/** A television's own browser. Its remote has arrows, OK and Back, and often no pointer. */
export const isTv = (userAgent: string): boolean =>
  /Web0S|webOS|NetCast|Tizen|SMART-TV|SmartTV|HbbTV|Android TV|GoogleTV|BRAVIA|AFT[A-Z]/.test(userAgent);

/** The remote's Back: 461 on LG, 10009 on Samsung, a name elsewhere. */
export const isBack = (e: { key: string; keyCode: number }): boolean =>
  e.keyCode === 461 || e.keyCode === 10009 || e.key === "GoBack" || e.key === "BrowserBack" || e.key === "XF86Back";
