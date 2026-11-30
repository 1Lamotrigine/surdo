export async function post(payload: unknown) {
  return fetch('/workspace/query/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRFToken': document.querySelector<HTMLInputElement>('[name=csrfmiddlewaretoken]')!.value,
    },
    body: JSON.stringify(payload),
  });
}
export const database = {
  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<{rows:T[]; affectedRows:number}> {
    const response = await post({mode:'records', sql, params});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }
};
