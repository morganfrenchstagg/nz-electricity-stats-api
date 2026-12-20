type Route = (request: Request) => Response | Promise<Response>;

// requests to the test harness itself, which go through to it as usual
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The services the worker requests (EMI, em6, Transpower and Slack), faked in the test process. The test harness sends
 * every request the worker makes outside itself through Node's global fetch, so replacing that here catches them, while
 * requests to the harness go through. A request no route answers fails, as it would if the service were down, and is
 * kept in `unmatched` so the test can fail on it (see useWorker), so the tests never reach the real services.
 */
export class FakeUpstreams {
  // every request the worker made, in order, that a route answered
  readonly requests: Request[] = [];
  readonly unmatched: string[] = [];

  private routes: [prefix: string, route: Route][] = [];
  private readonly realFetch = globalThis.fetch;

  install() {
    globalThis.fetch = this.fetch;
  }

  uninstall() {
    globalThis.fetch = this.realFetch;
  }

  // answers requests whose URL starts with prefix, in place of any route given for it before
  on(prefix: string, route: Route) {
    this.routes = [[prefix, route], ...this.routes.filter(([other]) => other !== prefix)];
  }

  // the requests made to URLs starting with prefix
  requestsTo(prefix: string): Request[] {
    return this.requests.filter((request) => request.url.startsWith(prefix));
  }

  reset() {
    this.routes = [];
    this.requests.length = 0;
    this.unmatched.length = 0;
  }

  private fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
    if (LOCAL_HOSTS.has(new URL(url).hostname)) {
      return this.realFetch(input, init);
    }

    const route = this.routes.find(([prefix]) => url.startsWith(prefix))?.[1];
    if (!route) {
      this.unmatched.push(url);
      throw new TypeError(`fetch failed: no fake upstream for ${url}`);
    }

    // the harness passes the worker's request as init, so its method, headers and body come with it. the body's read
    // here, so the test can read it again after the route has
    const body = init?.body == null ? undefined : await new Response(init.body).arrayBuffer();
    const request = new Request(url, { method: init?.method, headers: init?.headers, body });
    this.requests.push(request.clone());
    return route(request);
  };
}
