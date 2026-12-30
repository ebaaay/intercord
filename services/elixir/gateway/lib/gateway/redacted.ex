defmodule Intercord.Gateway.Redacted do
  @moduledoc """
  For a `GenServer` that holds what people wrote, or what signs them in. A
  failure or stop of it logs where it happened and nothing that it was handling.
  `use` it after `use GenServer`.

  Three things are needed, because each covers something else:

    * `format_status/1` covers the error report: state, last message, reason
      and `:sys` log.
    * Each callback is wrapped, because the exit reason also goes, as it is, to
      linked processes and to the `:supervisor` and `:proc_lib` reports. Its
      stack would hold the arguments of the call that failed.
    * The `:sensitive` flag, set before `init/1`, keeps the mailbox and the
      process dictionary out of reports and crash dumps.

  A module may replace `report_facts/1` with facts about its state that hold
  none of its contents.
  """

  defmodule Failure do
    @moduledoc "What is left of a failure: its kind."
    defexception [:cause]

    @impl true
    def message(%{cause: cause}), do: "a callback failed with #{inspect(cause)}, details left out"
  end

  defmacro __using__(_) do
    quote do
      # `use GenServer` has defined its defaults by now, so these see only the
      # module's own callbacks. A default holds nothing in its stack.
      Module.register_attribute(__MODULE__, :own_callbacks, accumulate: true)
      @on_definition Intercord.Gateway.Redacted
      @before_compile Intercord.Gateway.Redacted

      @doc false
      def report_facts(_state), do: :redacted
      defoverridable report_facts: 1

      @impl true
      def format_status(status),
        do: Intercord.Gateway.Redacted.format_status(status, &report_facts/1)
    end
  end

  @callbacks [
    init: 1,
    handle_call: 3,
    handle_cast: 2,
    handle_continue: 2,
    handle_info: 2,
    terminate: 2
  ]

  @doc false
  def __on_definition__(env, :def, name, arguments, _guards, _body) do
    callback = {name, length(arguments)}
    if callback in @callbacks, do: Module.put_attribute(env.module, :own_callbacks, callback)
  end

  def __on_definition__(_, _, _, _, _, _), do: :ok

  defmacro __before_compile__(env) do
    for {name, arity} <- env.module |> Module.get_attribute(:own_callbacks) |> Enum.uniq() do
      arguments = Macro.generate_arguments(arity, __MODULE__)
      first = if name == :init, do: quote(do: Process.flag(:sensitive, true))

      quote do
        defoverridable [{unquote(name), unquote(arity)}]

        @impl GenServer
        def unquote(name)(unquote_splicing(arguments)) do
          unquote(first)
          super(unquote_splicing(arguments))
        catch
          kind, reason -> Intercord.Gateway.Redacted.fail(kind, reason, __STACKTRACE__)
        end
      end
    end
  end

  @doc false
  # Must not raise, or OTP logs the status as it is.
  def format_status(status, facts) do
    Map.new(status, fn
      {:state, state} -> {:state, safely(facts, state)}
      {:reason, {%Failure{}, _} = reason} -> {:reason, reason}
      {:reason, reason} when is_atom(reason) -> {:reason, reason}
      {:log, _} -> {:log, []}
      {key, _} -> {key, :redacted}
    end)
  end

  defp safely(facts, state) do
    facts.(state)
  catch
    _, _ -> :redacted
  end

  @doc false
  def fail(kind, reason, stack) do
    cause =
      case kind do
        :error -> Exception.normalize(:error, reason, stack).__struct__
        other -> other
      end

    :erlang.raise(:error, %Failure{cause: cause}, Enum.map(stack, &without_arguments/1))
  end

  # A stack entry has the arguments of its call in place of their number.
  defp without_arguments({module, function, arguments, location}) do
    arity = if is_list(arguments), do: length(arguments), else: arguments
    {module, function, arity, Keyword.take(location, [:file, :line])}
  end

  defp without_arguments(_), do: {__MODULE__, :unknown, 0, []}
end
