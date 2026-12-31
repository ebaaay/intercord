defmodule Intercord.Gateway.Member.Mentions do
  @moduledoc false

  alias Intercord.Gateway.Member.Fields
  alias Intercord.Gateway.MemberProof

  def available(_, false), do: :ok
  def available(true, true), do: :ok
  def available(false, true), do: {:error, 404}
  def available(:unknown, true), do: {:error, :not_sent}

  def count?(value), do: is_integer(value) and value in 0..100

  def valid?(%{"everyone" => everyone, "members" => members, "roles" => roles} = mentions) do
    map_size(mentions) == 3 and is_boolean(everyone) and
      (everyone or members != [] or roles != []) and
      ids?(members, &MemberProof.member?/1) and
      ids?(roles, &(Fields.valid_id?(&1) and &1 != "everyone"))
  end

  def valid?(_), do: false

  defp ids?(ids, valid) when is_list(ids),
    do: Enum.all?(ids, valid) and Fields.strictly_increasing?(ids)

  defp ids?(_, _), do: false
end
