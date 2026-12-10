/* Browser adapter: the same core the Node server and the tests use, stored in localStorage. */
const LL = Ledgerline.create({
  store: {
    get: () => localStorage.getItem('ledgerline.v3'),
    set: v => localStorage.setItem('ledgerline.v3', v)
  }
});
