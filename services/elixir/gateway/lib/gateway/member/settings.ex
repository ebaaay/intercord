defmodule Intercord.Gateway.Member.Settings do
  @moduledoc """
  Reading and changing the community's name, description and join policy.

  The worker decides who may do this. Everyone reads the public values from the
  community's metadata, which `Member.Directory` serves.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.{CommunityText, Fields}
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_revision Fields.max_revision()

  @impl true
  def dispatch(conn, _, "GET", {:community, "/settings"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "editable_settings", session: session}),
         true <- valid_settings?(response) do
      {:ok, response}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "PUT", {:community, "/settings"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_result?(response, command) do
      # Connected members reload the name now. Nobody's session or call ends. A
      # repeated request wrote nothing, and its first answer told them already.
      if response["revision"] > command.revision and not response["retry"], do: tell(config)
      {:ok, response}
    else
      # The answer was lost, but the change may have been saved.
      {:error, 503} = error ->
        tell(config)
        error

      {:error, _} = error ->
        error

      _ ->
        tell(config)
        {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"PUT", {:community, "/settings"}, :keeps_voice}]

  defp tell(config), do: LiveFeed.publish_catalog(config.origin, config.community)

  defp command(
         %{
           "revision" => revision,
           "from" => from,
           "name" => name,
           "description" => description,
           "direct" => direct,
           "request_id" => request_id
         } = fields,
         session
       )
       when map_size(fields) == 6 and is_integer(revision) and revision in 0..(@max_revision - 1)//1 and
              is_boolean(direct) do
    if CommunityText.displayable?(name, CommunityText.max_name()) and
         (is_nil(description) or
            CommunityText.displayable?(description, CommunityText.max_description())) and
         valid_from?(from) and Fields.valid_id?(request_id),
       do:
         {:ok,
          %{
            op: "update_settings",
            session: session,
            revision: revision,
            from: from,
            name: name,
            description: description,
            direct: direct,
            request_id: request_id
          }},
       else: {:error, 422}
  end

  defp command(_, _), do: {:error, 422}

  # What the host sent before, perhaps from before a rule changed, so only the
  # types matter. The worker compares it with what is stored.
  defp valid_from?(%{"name" => name, "description" => description, "direct" => direct} = from),
    do: map_size(from) == 3 and is_binary(name) and (is_nil(description) or is_binary(description)) and is_boolean(direct)

  defp valid_from?(_), do: false

  # A stored description that clients cannot show still reaches the editor, so
  # that it can be replaced there.
  defp valid_settings?(
         %{"revision" => revision, "name" => name, "description" => description, "direct" => direct} =
           settings
       ) do
    map_size(settings) == 4 and is_integer(revision) and revision in 0..@max_revision and
      CommunityText.showable?(name, CommunityText.max_name()) and
      (is_nil(description) or (is_binary(description) and byte_size(description) <= 640)) and
      is_boolean(direct)
  end

  defp valid_settings?(_), do: false

  # Saving what is already there keeps the revision. A repeated request answers
  # with the revision that it made.
  defp valid_result?(%{"revision" => revision, "retry" => retry} = result, %{revision: read}) do
    map_size(result) == 2 and is_boolean(retry) and
      (revision === read + 1 or (revision === read and not retry))
  end

  defp valid_result?(_, _), do: false
end
