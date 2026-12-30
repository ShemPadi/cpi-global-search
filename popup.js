/*
 * CPI Global Search - toolbar window
 * Asks the content script in the current tab whether it is there. Needs no extra permission:
 * the address of the tab is never read, a tab without the extension simply does not answer.
 */
(async () => {
  const $ = (id) => document.getElementById(id);
  let tabId;
  const send = (action) => chrome.tabs.sendMessage(tabId, { cpisx: action });
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab.id;
    const answer = await send("ping");
    if (!answer || !answer.ok) throw new Error("no answer");
    $("msg").textContent = "This tab is ready.";
    $("actions").hidden = false;
    $("open").focus();
  } catch (e) {
    $("msg").textContent = "Open your SAP Integration Suite tenant first. If it is already open in this tab, reload the page.";
  }
  const act = (action) => async () => {
    try { await send(action); window.close(); } catch (e) { $("msg").textContent = "The page did not answer. Reload it and try again."; }
  };
  $("open").onclick = act("open");
  $("tour").onclick = act("tour");
})();
