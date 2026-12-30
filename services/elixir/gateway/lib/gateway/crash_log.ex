defmodule Intercord.Gateway.CrashLog do
  @moduledoc """
  One place that takes what a failing process was handling out of its crash
  log: values, stack arguments, last message, state and mailbox. Elixir's
  translator marks every crash report with `crash_reason`, whether a request,
  socket, `GenServer`, task or bare process failed. This primary filter runs
  after it and writes the report anew from the kind of failure and the stack.

  Not covered: Erlang's supervisor reports, which are off by default, and crash
  dumps of the whole VM.
  """

  # Anything else, such as a connection, is left out.
  @metadata ~w(pid gl time domain registered_name application mfa module function file line)a

  @doc "Add the filter after all others. Safe to repeat."
  def install do
    filters = Keyword.delete(:logger.get_primary_config().filters, __MODULE__)
    filter = {__MODULE__, {&__MODULE__.filter/2, []}}
    :ok = :logger.set_primary_config(:filters, filters ++ [filter])
  end

  @doc false
  # Logger removes a filter that raises and writes the report as it is, so a
  # report that cannot be rewritten is dropped.
  def filter(%{meta: %{crash_reason: crash} = meta} = event, _) do
    {kind, stack} = summary(crash)
    meta = meta |> Map.take(@metadata) |> Map.put(:crash_reason, {kind, stack})
    head = "Process #{inspect(meta[:pid])} terminating, failed with #{kind}\n"
    %{event | msg: {:string, head <> Exception.format_stacktrace(stack)}, meta: meta}
  catch
    _, _ -> :stop
  end

  def filter(event, _), do: event

  defp summary({reason, stack}) when is_list(stack),
    do: {kind(reason), Enum.map(stack, &frame/1)}

  defp summary(_), do: {"an unknown failure", []}

  # The name of an exception or the tag of a reason. Never a value.
  defp kind(%module{}), do: inspect(module)
  defp kind(reason) when is_atom(reason), do: inspect(reason)
  defp kind(reason) when is_tuple(reason) and tuple_size(reason) > 0, do: kind(elem(reason, 0))
  defp kind(_), do: "an unknown reason"

  # A stack entry has the arguments of its call in place of their number.
  defp frame({module, function, arguments, location}) do
    arity = if is_list(arguments), do: length(arguments), else: arguments
    {module, function, arity, Keyword.take(location, [:file, :line])}
  end

  defp frame(_), do: {__MODULE__, :unknown, 0, []}
end
